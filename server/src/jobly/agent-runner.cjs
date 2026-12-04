// Jobly agent runner — spawned by the HTTP endpoint as a child process using
// the SYSTEM node binary (Electron's embedded Node cannot require() the
// ESM-only p-limit that @midscene pulls in; system node >= 22.12 can).
// Also keeps a multi-minute Chrome+AI run off the server's event loop.
//
// Usage: node jobly/agent-runner.js <limit> '<profile JSON>'
// Prints one JSON result line to stdout.
"use strict";

const limit = Number(process.argv[2] || 1);
let profile = {};
try {
  profile = JSON.parse(process.argv[3] || "{}");
} catch {
  profile = {};
}

(async () => {
  const { runAgentOnce } = require("./agent");
  const result = await runAgentOnce({ limit, profile });
  console.log("__JOBLY_AGENT_RESULT__" + JSON.stringify(result));
  process.exit(0);
})().catch((e) => {
  const msg = String((e && e.message) || e).slice(0, 1500);
  try {
    // A TERM from /api/jobly/agent/stop races our catch (the interrupted
    // CDP/HTTP socket rejects with "socket hang up"). Never overwrite the
    // stop/done/error marker the controller already wrote — "stopped" must
    // win so the UI doesn't show an error after the user pressed Stop.
    const rs = require("./run-state");
    const st = rs.getState();
    if (!["stopped", "done", "error"].includes(st.status)) {
      rs.patch({
        status: "error",
        error: msg,
        current: null,
        finishedAt: new Date().toISOString(),
      });
    }
  } catch {}
  console.error("__JOBLY_AGENT_ERROR__" + msg);
  process.exit(1);
});