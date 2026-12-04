import { useState, useEffect, useCallback, useRef } from "preact/compat";
import { Briefcase, Play, Square, RefreshCw, Mail } from "lucide-preact";

// Jobly v2 — Jobs page. Queue + guardrails + agent run/watch/stop.
// Ported from v1's Jobs page onto the faster-chat UI patterns.

const PROFILE_FIELDS = [
  ["fullName", "Full name", "text", "Daniel Morgan"],
  ["email", "Email", "text", "you@example.com"],
  ["phone", "Phone", "text", "+1 555 000 1234"],
  ["linkedin", "LinkedIn URL", "text", "linkedin.com/in/you"],
  ["github", "GitHub URL", "text", "github.com/you"],
  ["doNotApply", "DO-NOT-APPLY domains (comma-separated)", "text", "currentemployer.com"],
  ["dailyCap", "Daily submission cap", "number", "5"],
];

export default function Jobs() {
  const [profile, setProfile] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [stats, setStats] = useState({ pending: 0, applied: 0, drafted: 0, skipped: 0, failed: 0, total: 0 });
  const [pullQuery, setPullQuery] = useState("software engineer");
  const [pulling, setPulling] = useState(false);
  const [runStatus, setRunStatus] = useState(null);
  const [agentBusy, setAgentBusy] = useState(false);
  const [gmail, setGmail] = useState(null);
  const [gmailUser, setGmailUser] = useState("");
  const [gmailPass, setGmailPass] = useState("");
  const pollRef = useRef(null);

  const api = (path, opts) => fetch(`/api/jobly${path}`, opts).then((r) => r.json());

  const loadJobs = useCallback(async () => {
    const [jobsData, profData] = await Promise.all([api("/jobs"), api("/profile")]);
    setJobs(jobsData.jobs || []);
    setProfile(profData.profile || {});
    const counts = (jobsData.jobs || []).reduce(
      (a, j) => ((a[j.status] = (a[j.status] || 0) + 1), a),
      { pending: 0, applied: 0, drafted: 0, skipped: 0, failed: 0, total: 0 }
    );
    counts.total = (jobsData.jobs || []).length;
    setStats(counts);
  }, []);

  const fetchRunStatus = useCallback(async () => {
    try {
      const r = await fetch("/api/jobly/agent/status");
      const d = await r.json();
      setRunStatus({ status: d.run?.status || null, state: d.state || null });
    } catch { /* mid-boot */ }
  }, []);

  const fetchGmailStatus = useCallback(async () => {
    try {
      const r = await fetch("/api/jobly/gmail/status");
      setGmail(await r.json());
    } catch { /* server mid-start */ }
  }, []);

  useEffect(() => {
    loadJobs();
    fetchRunStatus();
    fetchGmailStatus();
    const iv = setInterval(fetchRunStatus, 2000);
    pollRef.current = iv;
    return () => clearInterval(iv);
  }, []);

  const saveProfile = (patch) => setProfile({ ...profile, ...patch });

  const persistProfile = async () => {
    await fetch("/api/jobly/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
  };

  const pullJobs = async () => {
    setPulling(true);
    try {
      await api("/jobs/pull", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: pullQuery, limit: 24 }),
      });
      await loadJobs();
    } finally {
      setPulling(false);
    }
  };

  const runAgent = async (limit) => {
    if (!profile) return;
    setAgentBusy(true);
    try {
      const cfg = { ...profile };
      if (typeof cfg.doNotApply === "string")
        cfg.doNotApplyDomains = cfg.doNotApply.split(",").map((s) => s.trim()).filter(Boolean);
      const res = await fetch("/api/jobly/agent/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit, profile: cfg }),
      });
      const body = await res.json();
      if (!body.started && body.reason) console.warn("not started:", body.reason);
      fetchRunStatus();
    } finally {
      setAgentBusy(false);
    }
  };

  const stopAgent = async () => {
    await fetch("/api/jobly/agent/stop", { method: "POST" });
    fetchRunStatus();
  };

  const mark = async (url, status) => {
    await api("/jobs/mark", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, status }),
    });
    loadJobs();
  };

  const saveGmail = async () => {
    const r = await api("/gmail/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: gmailUser, appPassword: gmailPass }),
    });
    setGmailPass("");
    fetchGmailStatus();
    return r;
  };

  const testGmail = async () => {
    const r = await api("/gmail/test", { method: "POST" });
    setGmail((g) => ({ ...g, lastTest: r?.ok ? "ok" : "failed" }));
  };

  const running = runStatus?.status === "running";
  const state = runStatus?.state;

  return (
    <div className="mx-auto max-w-5xl p-4">
      <div className="mb-4 flex items-center gap-2">
        <Briefcase size={22} class="text-indigo-400" />
        <h1 class="text-xl font-semibold text-theme-text">Jobs</h1>
        <span class="ml-auto text-xs text-theme-text-muted">
          {stats.total} queued · {stats.applied} applied · {stats.pending} pending
        </span>
        <button
          onClick={loadJobs}
          className="rounded-lg border border-theme-sidebar-light p-1.5 text-theme-text-muted hover:text-theme-text"
          title="Refresh"
        >
          <RefreshCw size={14} />
        </button>
      </div>

      {/* Pull form */}
      <div class="mb-4 flex gap-2">
        <input
          value={pullQuery}
          onChange={(e) => setPullQuery(e.target.value)}
          placeholder='e.g. "senior data engineer"'
          class="flex-1 rounded-lg border border-theme-sidebar-light bg-theme-bg-secondary px-3 py-2 text-sm text-theme-text placeholder:text-theme-text-muted focus:outline-none focus:ring-2 focus:ring-indigo-500"
        />
        <button
          onClick={pullJobs}
          disabled={pulling}
          class="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {pulling ? "Pulling…" : "Pull jobs"}
        </button>
      </div>

      {/* Agent panel */}
      <div class="mb-4 rounded-xl border border-theme-sidebar-light bg-theme-bg-secondary p-4">
        <div class="mb-3 flex items-center justify-between">
          <h2 class="font-semibold text-theme-text">🤖 Agent</h2>
          <div class="flex gap-2">
            <button
              onClick={() => runAgent(1)}
              disabled={agentBusy || running || stats.pending === 0}
              class="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            >
              {running ? "Running…" : "▶ Run 1"}
            </button>
            <button
              onClick={() => runAgent(5)}
              disabled={agentBusy || running || stats.pending === 0}
              class="rounded-lg bg-indigo-700 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            >
              ▶ Run 5
            </button>
            {running && (
              <button onClick={stopAgent} class="rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-medium text-white">
                ■ Stop
              </button>
            )}
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          {PROFILE_FIELDS.map(([key, label, type, ph]) => (
            <label key={key} class="block text-xs text-theme-text-muted">
              {label}
              <input
                type={type}
                value={profile?.[key] ?? ""}
                placeholder={ph}
                onChange={(e) => saveProfile({ [key]: e.target.value })}
                class="mt-1 w-full rounded-md border border-theme-sidebar-light bg-theme-bg-primary px-3 py-1.5 text-sm text-theme-text focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </label>
          ))}
          <label class="flex items-end gap-2 text-xs text-theme-text-muted">
            <span>Autonomous submit</span>
            <input
              type="checkbox"
              checked={!!profile?.submit_enabled}
              onChange={(e) => saveProfile({ submit_enabled: e.target.checked ? 1 : 0 })}
              class="h-4 w-4 accent-indigo-600"
            />
            <span class="text-[10px] text-slate-400">(off = fills only, never clicks Submit)</span>
          </label>
        </div>

        <button
          onClick={persistProfile}
          class="mt-3 rounded-lg border border-theme-sidebar-light px-3 py-1.5 text-xs text-theme-text hover:bg-theme-bg-primary"
        >
          Save profile
        </button>

        {running && state && (
          <div class="mt-3 rounded-lg bg-theme-bg-primary p-3 text-xs">
            <div class="mb-1 flex justify-between text-theme-text-muted">
              <span>Current: {state.current || "—"}</span>
              <span>{state.done}/{state.total}</span>
            </div>
            <div class="h-1.5 w-full overflow-hidden rounded bg-theme-sidebar-light">
              <div
                class="h-full bg-indigo-500 transition-all"
                style={{ width: state.total ? `${(state.done / state.total) * 100}%` : "0%" }}
              />
            </div>
            {(state.recentLog || []).slice(-4).map((l, i) => (
              <div key={i} class="mt-1 text-theme-text-muted">› {l}</div>
            ))}
          </div>
        )}
      </div>

      {/* Gmail panel */}
      <div class="mb-4 rounded-xl border border-theme-sidebar-light bg-theme-bg-secondary p-4">
        <h2 class="mb-2 flex items-center gap-2 font-semibold text-theme-text">
          <Mail size={16} /> Gmail (verification codes)
        </h2>
        {gmail?.configured ? (
          <div class="flex items-center justify-between text-xs text-theme-text-muted">
            <span>Connected: {gmail.user}</span>
            <button onClick={testGmail} class="rounded border border-theme-sidebar-light px-2 py-1">Test</button>
          </div>
        ) : (
          <div class="grid grid-cols-1 gap-2 md:grid-cols-3">
            <input
              value={gmailUser}
              onChange={(e) => setGmailUser(e.target.value)}
              placeholder="you@gmail.com"
              class="rounded-md border border-theme-sidebar-light bg-theme-bg-primary px-3 py-1.5 text-sm text-theme-text"
            />
            <input
              type="password"
              value={gmailPass}
              onChange={(e) => setGmailPass(e.target.value)}
              placeholder="16-char app password"
              class="rounded-md border border-theme-sidebar-light bg-theme-bg-primary px-3 py-1.5 text-sm text-theme-text"
            />
            <button onClick={saveGmail} class="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm text-white">
              Connect
            </button>
          </div>
        )}
      </div>

      {/* Queue */}
      <div class="rounded-xl border border-theme-sidebar-light bg-theme-bg-secondary p-4">
        <h2 class="mb-3 font-semibold text-theme-text">📋 Queue</h2>
        {jobs.length === 0 ? (
          <p class="py-6 text-center text-sm text-theme-text-muted">
            No jobs yet — pull some above to get started.
          </p>
        ) : (
          <div class="flex flex-col gap-2">
            {jobs.slice(0, 50).map((j) => (
              <div key={j.url} class="flex items-center justify-between rounded-lg bg-theme-bg-primary p-2.5">
                <div class="min-w-0 flex-1">
                  <div class="truncate text-sm text-theme-text">{j.title}</div>
                  <div class="text-xs text-theme-text-muted">{j.company} · {j.source}</div>
                </div>
                <span
                  class={
                    "mx-2 rounded px-2 py-0.5 text-[10px] uppercase " +
                    (j.status === "applied"
                      ? "bg-green-900/50 text-green-400"
                      : j.status === "drafted"
                        ? "bg-indigo-900/50 text-indigo-300"
                        : j.status === "failed"
                          ? "bg-rose-900/50 text-rose-400"
                          : "bg-theme-sidebar-light text-theme-text-muted")
                  }
                >
                  {j.status}
                </span>
                {j.status === "pending" && (
                  <div class="flex gap-1">
                    <button onClick={() => mark(j.url, "applied")} class="rounded px-2 py-1 text-xs text-green-400 hover:bg-theme-sidebar-light">✓</button>
                    <button onClick={() => mark(j.url, "skipped")} class="rounded px-2 py-1 text-xs text-theme-text-muted hover:bg-theme-sidebar-light">✕</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
