// Jobly — watch-live run state (SPEC v1 #5: watch-live UI, pause/skip).
// The Midscene agent runs as a child process for up to ~10 minutes; the
// HTTP request that started it must NOT block that long, and the UI needs
// to see progress while it runs. This module is the shared mailbox between
// the child (writer) and the server/UI (reader), backed by a small JSON
// file so it works identically in the packaged app (JOBLY_RUN_STATE_FILE
// points into userData just like the queue file).
//
// State shape:
//   { status: "idle"|"running"|"done"|"error"|"stopped",
//     runId, pid, startedAt, finishedAt,
//     total, done,            // progress counters
//     current: {index,title,company,url} | null,  // job being processed now
//     recentLog: [string],    // ring buffer (last 30 lines) — live transcript
//     results: [...],         // per-job outcome, appended as each job finishes
//     skipped: [...],         // guardrail-blocked jobs (do-not-apply/cap)
//     note, error }           // short human message
"use strict";

const fs = require("fs");
const path = require("path");

const RUN_STATE_PATH =
  process.env.JOBLY_RUN_STATE_FILE ||
  path.join(__dirname, "..", "storage", "jobly-run-state.json");

const MAX_LOG = 30;
const MAX_RESULTS = 50;

function idle() {
  return {
    status: "idle",
    runId: null,
    pid: null,
    startedAt: null,
    finishedAt: null,
    total: 0,
    done: 0,
    current: null,
    recentLog: [],
    results: [],
    skipped: [],
    note: null,
    error: null,
  };
}

function load() {
  try {
    const st = JSON.parse(fs.readFileSync(RUN_STATE_PATH, "utf8"));
    return { ...idle(), ...st, recentLog: st.recentLog || [], results: st.results || [], skipped: st.skipped || [] };
  } catch {
    return idle();
  }
}

function save(state) {
  fs.mkdirSync(path.dirname(RUN_STATE_PATH), { recursive: true });
  const tmp = RUN_STATE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, RUN_STATE_PATH);
}

// Merge a partial update into the current state and persist. Append-only
// fields (recentLog, results) concatenate and stay bounded.
function patch(p) {
  const cur = load();
  const next = { ...cur, ...p };
  if (p.recentLog) next.recentLog = [...(cur.recentLog || []), ...p.recentLog].slice(-MAX_LOG);
  if (p.results) next.results = [...(cur.results || []), ...p.results].slice(-MAX_RESULTS);
  if (p.skipped) next.skipped = [...(cur.skipped || []), ...p.skipped].slice(-50);
  save(next);
  return next;
}

function getState() {
  return load();
}

// Begin a run. Only called by the agent child once it knows work exists.
function initRun({ runId, total }) {
  const st = {
    status: "running",
    runId: runId || `cli-${Date.now().toString(36)}`,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    total: Number(total) || 0,
    done: 0,
    current: null,
    recentLog: [],
    results: [],
    skipped: [],
    note: null,
    error: null,
  };
  save(st);
  return st;
}

module.exports = {
  getState,
  patch,
  initRun,
  RUN_STATE_PATH,
};