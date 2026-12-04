import { Database } from "bun:sqlite";
import { config } from "dotenv";

config();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobly_jobs (
  url TEXT PRIMARY KEY,
  title TEXT,
  company TEXT,
  source TEXT,
  description TEXT,
  status TEXT DEFAULT 'pending',
  pulled_at INTEGER,
  updated_at INTEGER,
  agent_result TEXT
);
CREATE TABLE IF NOT EXISTS jobly_runs (
  id TEXT PRIMARY KEY,
  status TEXT DEFAULT 'running',
  started_at INTEGER,
  done INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
  current_job TEXT
);
CREATE TABLE IF NOT EXISTS jobly_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  full_name TEXT DEFAULT '',
  email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  linkedin TEXT DEFAULT '',
  github TEXT DEFAULT '',
  do_not_apply TEXT DEFAULT '',
  daily_cap INTEGER DEFAULT 5,
  submit_enabled INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const VALID_STATUSES = new Set(["pending", "drafted", "applied", "skipped", "failed"]);

// Branding seed — matches faster-chat's settings table (key/value/updated_at).
// Runs only when the key is missing, so admin-panel edits are never clobbered.
function seedBranding(db) {
  const now = Date.now();
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)"
  );
  stmt.run("appName", "Jobly", now);
  stmt.run("logoIcon", "Rocket", now);
}

export class JoblyDb {
  constructor(dbPath = process.env.DATABASE_URL?.replace("sqlite://", "") || "./data/chat.db") {
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    // jobly_profile: exactly one row, id=1
    this.db
      .prepare("INSERT OR IGNORE INTO jobly_profile (id) VALUES (1)")
      .run();
    try {
      seedBranding(this.db);
    } catch {
      // settings table may not exist in isolated test DBs — jobly tables still work
    }
  }

  // --- jobs ---

  upsertJob({ url, title, company, source, description }) {
    if (!url) throw new Error("url is required");
    this.db
      .prepare(
        `INSERT INTO jobly_jobs (url, title, company, source, description, status, pulled_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(url) DO UPDATE SET
           title = excluded.title,
           company = excluded.company,
           source = excluded.source,
           description = excluded.description,
           updated_at = excluded.updated_at`
      )
      .run(
        url,
        title ?? null,
        company ?? null,
        source ?? null,
        description ?? null,
        Date.now(),
        Date.now()
      );
    return this.db.prepare("SELECT * FROM jobly_jobs WHERE url = ?").get(url);
  }

  listJobs(status = null) {
    const rows = status
      ? this.db.prepare("SELECT * FROM jobly_jobs WHERE status = ? ORDER BY pulled_at DESC").all(status)
      : this.db.prepare("SELECT * FROM jobly_jobs ORDER BY pulled_at DESC").all();
    return rows.map((r) => ({ ...r, agent_result: r.agent_result ? JSON.parse(r.agent_result) : null }));
  }

  getJob(url) {
    const row = this.db.prepare("SELECT * FROM jobly_jobs WHERE url = ?").get(url);
    return row ? { ...row, agent_result: row.agent_result ? JSON.parse(row.agent_result) : null } : null;
  }

  markJob(url, status) {
    if (!VALID_STATUSES.has(status)) throw new Error(`Invalid status: ${status}`);
    const r = this.db
      .prepare("UPDATE jobly_jobs SET status = ?, updated_at = ? WHERE url = ?")
      .run(status, Date.now(), url);
    if (r.changes === 0) throw new Error(`Job not found: ${url}`);
    return this.getJob(url);
  }

  setAgentResult(url, result) {
    this.db
      .prepare("UPDATE jobly_jobs SET agent_result = ?, status = ?, updated_at = ? WHERE url = ?")
      .run(JSON.stringify(result), result?.status ?? "drafted", Date.now(), url);
  }

  // --- guardrails ---

  appliedToday() {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    return this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM jobly_jobs WHERE status = 'applied' AND updated_at >= ?"
      )
      .get(startOfDay.getTime()).n;
  }

  getProfile() {
    return this.db.prepare("SELECT * FROM jobly_profile WHERE id = 1").get();
  }

  saveProfile(patch) {
    const allowed = [
      "full_name", "email", "phone", "linkedin", "github",
      "do_not_apply", "daily_cap", "submit_enabled",
    ];
    const sets = [];
    const vals = [];
    for (const k of allowed) {
      if (patch[k] !== undefined) {
        sets.push(`${k} = ?`);
        vals.push(patch[k]);
      }
    }
    if (!sets.length) return this.getProfile();
    this.db.prepare(`UPDATE jobly_profile SET ${sets.join(", ")} WHERE id = 1`).run(...vals);
    return this.getProfile();
  }

  // --- runs ---

  createRun(id, total) {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO jobly_runs (id, status, started_at, done, total) VALUES (?, 'running', ?, 0, ?)"
      )
      .run(id, Date.now(), total);
    return this.getRun(id);
  }

  updateRunProgress(id, done, currentJob) {
    this.db
      .prepare("UPDATE jobly_runs SET done = ?, current_job = ? WHERE id = ?")
      .run(done, currentJob ?? null, id);
  }

  finishRun(id, status) {
    this.db.prepare("UPDATE jobly_runs SET status = ? WHERE id = ?").run(status, id);
  }

  getRun(id) {
    return this.db.prepare("SELECT * FROM jobly_runs WHERE id = ?").get(id);
  }

  // --- settings (branding) ---

  allSettings() {
    return Object.fromEntries(
      this.db.prepare("SELECT key, value FROM settings").all().map((r) => [r.key, r.value])
    );
  }

  close() {
    this.db.close();
  }
}
