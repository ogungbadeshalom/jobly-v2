import { Hono } from "hono";
import { z } from "zod";
import { JoblyDb } from "./db.js";
import { pullFromAts, queryTokens } from "./ats.js";
import { ensureSession, requireRole } from "../middleware/auth.js";

// Jobly v2 domain routes — ported from v1 endpoints/jobly.js onto Hono +
// SQLite. All routes require a session (faster-chat auth); agent control
// additionally requires admin.

export function createJoblyRouter({ jdb: injectedDb } = {}) {
  const joblyRouter = new Hono();
  const jdb = injectedDb ?? new JoblyDb(); // same SQLite file as faster-chat's own db

  // PUBLIC: the Electron shell's identity check polls this to confirm the
  // server it spawned is actually answering (v1 waitForServer contract).
  // Must stay unauthenticated — the shell has no session at boot time.
  joblyRouter.get("/health", (c) => c.json({ ok: true, app: "jobly" }));

  joblyRouter.use("*", ensureSession);

  // --- jobs ---

  joblyRouter.get("/jobs", async (c) => {
    const status = c.req.query("status") || null;
    const jobs = jdb.listJobs(status);
    return c.json({ jobs });
  });

  const PullSchema = z.object({
    query: z.string().optional(),
    limit: z.number().int().min(5).max(50).optional(),
  });

  joblyRouter.post("/jobs/pull", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { query, limit } = PullSchema.parse(body);
    const q = String(query || "").trim() || "software engineer";
    const lim = limit ?? 30;
    const atsJobs = await pullFromAts(q, lim);
    let added = 0;
    let skipped = 0;
    for (const j of atsJobs) {
      const existing = jdb.getJob(j.url);
      if (existing) {
        skipped++;
      } else {
        jdb.upsertJob(j);
        added++;
      }
    }
    const total = jdb.listJobs().length;
    return c.json({ added, skipped, total, query: q });
  });

  const MarkSchema = z.object({
    url: z.string().min(1),
    status: z.enum(["applied", "skipped", "pending"]),
  });

  joblyRouter.post("/jobs/mark", async (c) => {
    const { url, status } = MarkSchema.parse(await c.req.json());
    const job = jdb.markJob(url, status);
    return c.json({ ok: true, url, status, title: job.title });
  });

  // --- profile (single-user desktop) ---

  joblyRouter.get("/profile", (c) => c.json({ profile: jdb.getProfile() }));

  joblyRouter.put("/profile", requireRole("admin"), async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const profile = jdb.saveProfile(body);
    return c.json({ profile });
  });

  // --- agent control (ported v1 contract) ---

  joblyRouter.post("/agent/run", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const limit = Math.min(Number(body.limit) || 5, 25);
    const profile = jdb.getProfile();

    // Guardrails BEFORE any Chrome launch (v1 hard rule):
    // 1) do-not-apply domain gate  2) daily submission cap
    const pending = jdb.listJobs("pending").slice(0, limit);
    const doNotApply = String(profile.do_not_apply || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const skipped = [];
    const runnable = [];
    for (const job of pending) {
      let host = "";
      try {
        host = new URL(job.url).hostname.replace(/^www\./, "").toLowerCase();
      } catch {
        skipped.push({ url: job.url, reason: "unparseable url" });
        continue;
      }
      const blocked = doNotApply.find((d) => host === d || host.endsWith(`.${d}`));
      if (blocked) {
        skipped.push({ url: job.url, reason: `do-not-apply: ${blocked}` });
        continue;
      }
      runnable.push(job);
    }

    // Daily cap counts already-applied today + what this run would add.
    const cap = profile.daily_cap ?? 5;
    const remaining = Math.max(0, cap - jdb.appliedToday());
    const capped = profile.submit_enabled ? runnable.slice(0, Math.max(0, remaining)) : runnable;
    const overCap = runnable.length - capped.length;
    for (const job of runnable.slice(capped.length)) {
      skipped.push({ url: job.url, reason: `daily cap (${cap}) reached` });
    }

    if (!capped.length) {
      return c.json({ started: false, skipped, reason: "no runnable jobs after guardrails" });
    }

    // Non-blocking spawn (v1 contract): 202 + runId; child writes run-state.
    const { spawnAgentRun } = await import("./agent-spawn.js");
    const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    jdb.createRun(runId, capped.length);
    const childJobs = capped.map((j) => ({
      url: j.url, title: j.title, company: j.company, source: j.source,
    }));
    const { pid } = spawnAgentRun({
      runId,
      jobs: childJobs,
      profile: {
        fullName: profile.full_name,
        email: profile.email,
        phone: profile.phone,
        linkedin: profile.linkedin,
        github: profile.github,
        doNotApplyDomains: doNotApply,
        dailyCap: cap,
        submit: !!profile.submit_enabled,
      },
      db: jdb,
    });
    return c.json({ started: true, runId, pid, total: capped.length, skipped }, 202);
  });

  joblyRouter.get("/agent/status", async (c) => {
    const { readRunState } = await import("./agent-spawn.js");
    const run = jdb.db
      .prepare("SELECT * FROM jobly_runs ORDER BY started_at DESC LIMIT 1")
      .get();
    const stateFile = run ? readRunState(run.id) : null;
    return c.json({
      run: run ?? null,
      // Child's live state (recentLog ring, current job, done/total) — v1 shape
      state: stateFile,
    });
  });

  joblyRouter.post("/agent/stop", async (c) => {
    const runs = jdb.db.prepare("SELECT * FROM jobly_runs WHERE status = 'running' ORDER BY started_at DESC LIMIT 1").get();
    if (!runs) return c.json({ ok: false, error: "no active run" }, 404);
    const { stopAgentRun } = await import("./agent-spawn.js");
    stopAgentRun(runs.id);
    jdb.finishRun(runs.id, "stopped");
    return c.json({ ok: true, runId: runs.id });
  });

  // --- gmail verification-code hook (ported v1) ---

  joblyRouter.get("/gmail/status", async (c) => {
    const { default: gmailCodes } = await import("./gmail-codes.cjs");
    return c.json(gmailCodes.status());
  });

  joblyRouter.get("/gmail/codes", async (c) => {
    const { default: gmailCodes } = await import("./gmail-codes.cjs");
    const minutes = Math.min(Number(c.req.query("minutes")) || 15, 60);
    const r = await gmailCodes.fetchCodes({ minutes, limit: 15 });
    return c.json(r);
  });

  const GmailConfigSchema = z.object({
    user: z.string().email().optional(),
    appPassword: z.string().min(8).max(64).optional(),
  });

  joblyRouter.post("/gmail/config", requireRole("admin"), async (c) => {
    const { default: gmailCodes } = await import("./gmail-codes.cjs");
    const { user, appPassword } = GmailConfigSchema.parse(await c.req.json());
    const r = await gmailCodes.saveCreds({ user, appPassword });
    return c.json(r);
  });

  joblyRouter.post("/gmail/test", async (c) => {
    const { default: gmailCodes } = await import("./gmail-codes.cjs");
    return c.json(await gmailCodes.testConnection());
  });

  joblyRouter.post("/gmail/clear", requireRole("admin"), async (c) => {
    const { default: gmailCodes } = await import("./gmail-codes.cjs");
    return c.json(gmailCodes.clearCreds());
  });

  return joblyRouter;
}
