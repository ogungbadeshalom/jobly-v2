// Jobly v2 — agent spawn controller (parent side).
// Ports v1's spawn contract: non-blocking child, run-state JSON file,
// sentinel markers on stdout, stop wins, orphan-Chrome cleanup.
//
// v2 changes vs v1:
// - Jobs are passed via JOBLY_RUN_JOBS env (guardrail-filtered by the route);
//   the child never touches the queue store — the parent persists outcomes
//   to SQLite from the __JOBLY_AGENT_RESULT__ marker.
// - AI config resolves from faster-chat's provider table (what the user set
//   in the UI) instead of hardcoded env. Fallbacks keep CLI usage working.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dbUtils } from "../lib/db.js";
import { decryptApiKey } from "../lib/encryption.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = process.env.JOBLY_RUNS_DIR || path.join(process.cwd(), "data", "jobly-runs");

// Active children: runId -> { proc, stateFile }
const activeRuns = new Map();

// Resolve the AI config from the enabled provider rows (faster-chat admin
// panel is the source of truth). Prefers glm/deepseek models when present.
export function getAgentAIConfig() {
  try {
    const providers = dbUtils.getEnabledProviders();
    for (const p of providers) {
      if (!p.encrypted_key) continue;
      let apiKey = null;
      try {
        apiKey = decryptApiKey(p.encrypted_key, p.iv, p.auth_tag);
      } catch {
        continue; // undecryptable — try next provider
      }
      const models = dbUtils.getModelsByProvider(p.id) || [];
      const enabled = models.filter((m) => m.enabled === 1).map((m) => m.model_id);
      // Prefer agentic-capable instruct models over embedders
      const preferred =
        enabled.find((m) => /glm/i.test(m)) ||
        enabled.find((m) => /deepseek/i.test(m)) ||
        enabled.find((m) => !/bge|embed/i.test(m)) ||
        enabled[0];
      if (!preferred) continue;
      return {
        name: p.name,
        apiKey,
        baseUrl: p.base_url,
        model: preferred,
        family: /glm/i.test(preferred) ? "auto-glm" : "auto",
      };
    }
  } catch {
    /* fall through to defaults */
  }
  return null; // caller falls back to baked-in defaults
}

function buildChildEnv({ runId, jobs, profile }) {
  const env = {
    ...process.env,
    JOBLY_RUN_ID: runId,
    JOBLY_RUN_STATE_FILE: path.join(RUNS_DIR, `${runId}.state.json`),
    // AI config: DB provider wins, baked-in fallbacks stay in agent.cjs
    ...(getAgentAIConfig() ?? {}),
  };
  // Map provider config keys to Midscene's env contract
  if (env.model) {
    env.MIDSCENE_MODEL_NAME = env.model;
    env.MIDSCENE_MODEL_API_KEY = env.apiKey;
    env.MIDSCENE_MODEL_BASE_URL = env.baseUrl;
    env.MIDSCENE_MODEL_FAMILY = env.family;
  }
  env.JOBLY_RUN_JOBS = JSON.stringify(jobs);
  return env;
}

// Spawn the runner child. runId comes from the route (it owns the DB row).
// Dev: bun runs the .cjs directly. Packaged: Electron binary as pure Node
// (JOBLY_NODE_BIN + ELECTRON_RUN_AS_NODE), same pattern as v1 — portable to
// Windows with no system Node.
export function spawnAgentRun({ runId: externalRunId, jobs, profile, db: jdb }) {
  const runId = externalRunId || `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const stateFile = path.join(RUNS_DIR, `${runId}.state.json`);

  const env = buildChildEnv({ runId, jobs, profile });
  env.JOBLY_RUN_STATE_FILE = stateFile;
  env.JOBLY_RUN_JOBS = JSON.stringify(jobs);

  const nodeBin = process.env.JOBLY_NODE_BIN || "bun";
  const isElectronNode = !!process.env.JOBLY_NODE_BIN;
  const args = isElectronNode
    ? [path.join(__dirname, "agent-runner.cjs"), String(jobs.length), JSON.stringify(profile)]
    : [path.join(__dirname, "agent-runner.cjs"), String(jobs.length), JSON.stringify(profile)];

  const proc = spawn(nodeBin, args, {
    cwd: path.join(__dirname, "..", ".."), // server/ — so ./data resolves
    env: isElectronNode ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 4 * 1024 * 1024,
  });

  activeRuns.set(runId, { proc, stateFile });

  let stdout = "";
  proc.stdout.on("data", (d) => (stdout += d.toString()));
  proc.stderr.on("data", (d) => {
    /* child logs its own run-state; stderr only for crashes */
  });

  // Watcher: on exit, parse the result marker and persist outcomes to SQLite.
  proc.on("exit", (code) => {
    activeRuns.delete(runId);
    let result = null;
    const line = stdout.split("\n").find((l) => l.startsWith("__JOBLY_AGENT_RESULT__"));
    if (line) {
      try {
        result = JSON.parse(line.slice("__JOBLY_AGENT_RESULT__".length));
      } catch {
        /* marker parse failure — fall back to code-based status */
      }
    }
    if (result?.results) {
      for (const r of result.results) {
        try {
          jdb.setAgentResult(r.url, {
            ok: r.ok,
            status: r.status,
            log: r.log,
            at: new Date().toISOString(),
          });
        } catch {
          /* unknown url — skip */
        }
      }
    }
    const finalStatus = result ? "completed" : code === 0 ? "completed" : "error";
    try {
      jdb.finishRun(runId, finalStatus);
    } catch {
      /* run row already terminal (stopped) */
    }
  });

  return { runId, pid: proc.pid };
}

// Stop: TERM the child first — its own catch handler must never overwrite
// "stopped" (v1 lesson). Then clean up orphaned Chrome (the copied profile
// is disposable). Bracket-trick NOT needed here: the server's own cmdline
// never contains this pattern.
export function stopAgentRun(runId) {
  const run = activeRuns.get(runId);
  if (!run) return false;
  try {
    run.proc.kill("SIGTERM");
  } catch {
    /* already dead */
  }
  setTimeout(() => {
    try {
      run.proc.kill("SIGKILL");
    } catch {}
  }, 3000);
  try {
    execFile("pkill", ["-f", "jobly[/]chrome-profile"]);
  } catch {
    /* chrome may not be running */
  }
  return true;
}

// Read the child's run-state file (v1 pattern — the UI's live log source).
export function readRunState(runId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(RUNS_DIR, `${runId}.state.json`), "utf8"));
  } catch {
    return null;
  }
}
