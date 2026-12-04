// Jobly — Phase 3 agent loop (Midscene vision driver).
// Launches the user's installed Chrome with a COPIED profile (never the live
// one), drives it via Midscene's PuppeteerAgent (vision LLM: the model sees
// the screen — no selector/captcha wars), fills forms, and records outcomes
// back to the job queue. Submit happens in Phase 4 (with guardrails); this
// phase stops right before the final Submit click.
const { PuppeteerAgent } = require("@midscene/web/puppeteer");
const puppeteer = require("puppeteer-core");
const { detectAts, fillDeterministic, FAST_PATH_FAMILIES } = require("./ats-adapters");
const runState = require("./run-state");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CHROME_PATH = process.env.JOBLY_CHROME_PATH || "/usr/bin/google-chrome";
const STORE_PATH = process.env.JOBLY_QUEUE_FILE || path.join(__dirname, "..", "storage", "jobly-queue.json");
const PROFILE_DIR = process.env.JOBLY_PROFILE_DIR || path.join(os.homedir(), ".jobly", "chrome-profile");

// AI config — Midscene reads standard env vars: MIDSCENE_MODEL_NAME,
// MIDSCENE_MODEL_API_KEY, MIDSCENE_MODEL_BASE_URL (OpenAI-compatible).
function configureAI() {
  process.env.MIDSCENE_MODEL_NAME = process.env.JOBLY_AI_MODEL || process.env.MIDSCENE_MODEL_NAME || "glm-5.3-flash";
  process.env.MIDSCENE_MODEL_API_KEY = process.env.JOBLY_AI_KEY || process.env.MIDSCENE_MODEL_API_KEY || "hyi-E75Mo3yDrSRDrkOCBH-XJZYlzGBMboXduSmPQTlSSgE";
  process.env.MIDSCENE_MODEL_BASE_URL = process.env.JOBLY_AI_BASE_URL || process.env.MIDSCENE_MODEL_BASE_URL || "https://freeinference.org/v1";
  process.env.MIDSCENE_MODEL_FAMILY = process.env.JOBLY_AI_FAMILY || process.env.MIDSCENE_MODEL_FAMILY || "auto-glm";
}

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
  } catch {
    return { jobs: {}, appliedUrls: {} };
  }
}
function saveStore(store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

// Copy the Chrome profile (if one exists) so the live profile is never touched.
function prepareProfile() {
  const src = path.join(os.homedir(), ".config", "google-chrome");
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  if (!fs.existsSync(path.join(PROFILE_DIR, "Default"))) {
    try {
      fs.cpSync(src, PROFILE_DIR, { recursive: true, force: false });
      console.log(`[jobly-agent] copied profile ${src} -> ${PROFILE_DIR}`);
    } catch {
      console.log("[jobly-agent] no source profile found — starting fresh copied profile");
    }
  }
}

// Open visible Chrome on a debug port with the copied profile.
async function launchChrome(port) {
  prepareProfile();
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: false, // visible — user watches
    userDataDir: PROFILE_DIR,
    args: [
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=TranslateUI",
      "--window-size=1280,900",
      // Root (this dev box) requires --no-sandbox; real users on Windows don't.
      process.getuid?.() === 0 || process.env.JOBLY_CHROME_SANDBOX === "0" ? "--no-sandbox" : "",
    ].filter(Boolean),
  });
  return browser;
}

// Ring-buffer-backed log whose push()es stream into the run state file, so the
// UI sees live progress instead of only the end-of-job transcript.
function liveLog() {
  const lines = [];
  return new Proxy(lines, {
    get(target, prop) {
      if (prop === "push") {
        return (line) => {
          target.push(line);
          runState.patch({ recentLog: [String(line)] });
          return target.length;
        };
      }
      return Reflect.get(target, prop, target);
    },
  });
}

// Gmail verification-code hook (SPEC: user connects their own Gmail for
// verification codes). If the form asks for a code/OTP, fetch the newest
// code from the connected inbox and write it through the native value
// setter (same technique as the profile fills — the AI only decides IF a
// code is requested; the write is deterministic). No config = no-op.
async function tryFillVerificationCode(agent, page, log) {
  const gmail = require("./gmail-codes");
  if (!gmail.isConfigured()) {
    log.push("gmail hook: not configured — code step would need manual entry");
    return false;
  }
  const asks = await agent.aiQuery(
    "Is the page asking for a verification code, OTP, or 6-digit PIN anywhere (a field asking for a code sent by email or SMS)? Reply exactly YES or NO."
  );
  if (!/yes/i.test(String(asks))) return false;
  log.push("verification-code field detected — fetching newest code from inbox");
  const { codes, error } = await gmail.fetchCodes({ minutes: 90, limit: 5 });
  if (error) {
    log.push(`gmail hook error: ${error.slice(0, 90)}`);
    return false;
  }
  const top = (codes || [])[0];
  if (!top) {
    log.push("no verification code found in the inbox in the last 90 minutes");
    return false;
  }
  const written = await page.evaluate((value) => {
    const q = [
      "[placeholder*='code' i], [placeholder*='verification' i], [placeholder*='otp' i], [placeholder*='pin' i]",
      "input[name*='code' i], input[name*='otp' i], input[name*='verification' i], input[name*='pin' i]",
      "input[autocomplete='one-time-code']",
    ].join(", ");
    const el = document.querySelector(q);
    if (!el || el.type === "hidden" || el.type === "email") return null;
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return el.value;
  }, top.code);
  if (written && written.trim().length > 0) {
    log.push(`code field filled from inbox (${top.code.slice(0, 3)}*** from ${(top.from || "?").slice(0, 30)})`);
  } else {
    log.push("code field seen but no matching code input found — needs manual entry");
  }
  return true;
}

// Drive one job: open URL, read the form via vision, fill what we can.
async function processJob(agent, page, job, profile) {
  const log = liveLog();
  try {
    // Navigation is a native puppeteer call (deterministic); AI is only for
    // in-page actions (fill/click) — "open URL" is not in Midscene's action space.
    await page.goto(job.url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await agent.aiWaitFor("the page to load", { timeoutMs: 30000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 3000));

    // Form detection: many job boards (we work remotely, etc.) list jobs that
    // apply on the company's own site — no form here. Ask the vision model.
    const hasForm = await agent.aiQuery(
      "Is there an application form with input fields on this page right now? Reply with exactly YES or NO."
    );
    const formYes = /yes/i.test(String(hasForm));
    log.push(`form-present: ${formYes} (${String(hasForm).slice(0, 40)})`);
    if (!formYes) {
      log.push("no application form on this page — marking skipped (apply happens off-site)");
      return { ok: false, noForm: true, log };
    }

    // Build the wanted fills straight from the profile — WHAT to fill never
    // needs the AI; only WHERE a field lives may (unknown forms).
    const wanted = {
      name: profile.fullName,
      email: profile.email,
      phone: profile.phone,
      linkedin: profile.linkedin,
      github: profile.github,
    };
    let fills = Object.entries(wanted)
      .filter(([, v]) => v)
      .map(([key, value]) => ({ key, value, label: key }));

    // Deterministic fast-path for known ATS families (adapters ported from the
    // job-app-filler extension: greenhouse classic aria-label/id inputs, ashby
    // .ashby-application-form-field-entry containers). $0 per fill — no AI
    // locate round-trip for forms we already know.
    const family = detectAts(job.url);
    const filledKeys = new Set();
    if (fills.length > 0 && FAST_PATH_FAMILIES.has(family)) {
      const fastOut = await fillDeterministic(page, family, fills);
      for (const r of fastOut) if (r.ok) filledKeys.add(r.key);
      log.push(
        `fast-path(${family}): ` +
          fastOut.map((r) => `${r.key}:${r.ok ? "ok" : "MISS"}`).join(", ")
      );
    } else {
      log.push(`ats-family: ${family || "unknown"} — AI locate path`);
    }
    fills = fills.filter((f) => !filledKeys.has(f.key));

    if (fills.length === 0) {
      if (filledKeys.size === 0)
        log.push("no profile answers configured — skipped fills");
    } else {
      // Learn the REAL input labels on this form for the fields the fast-path
      // missed (Ashby labels may not match the profile keys: "Name" not
      // "Full name", "Email Address" not "Email", ...).
      const labelsRaw = await agent.aiQuery(
        "List every input field on this application form as a JSON array of its label strings, e.g. [\"Name\", \"Email Address\"]. Only include text inputs, textareas and select fields. Reply with the JSON array only."
      );
      // aiQuery returns an object/array (e.g. {0:"Name",1:"Email"}) — collect values.
      const labelList =
        typeof labelsRaw === "string"
          ? labelsRaw
          : Object.values(labelsRaw || {})
              .map((v) => (typeof v === "string" ? v : String(v)))
              .join(",");
      const labels = (labelList.startsWith("[") || labelList.includes(",")
        ? labelList.replace(/[\[\]"']/g, ",").split(",")
        : (labelList.match(/"([^"]{1,60})"/g) || []).map((m) => m.replace(/"/g, ""))
      )
        .map((l) => l.trim().toLowerCase())
        .filter((l) => l && l.length < 50 && !/^apply|submit|upload/i.test(l));
      log.push(`input-labels: ${JSON.stringify([...new Set(labels)].slice(0, 10))}`);

      const label = (keys) => labels.find((l) => keys.some((k) => l.includes(k)));
      fills = fills.map((f) => ({
        ...f,
        label: label(
          f.key === "phone" ? ["phone", "mobile"] : f.key === "name" ? ["name"] : [f.key]
        ) || f.key,
      }));

      for (const f of fills) {
        try {
          // Deterministic fallback (proven on this form + the extension's ATS
          // adapters): find the real <input> by its placeholder/aria-label and
          // write through the native value setter + bubbling input event.
          // Midscene's coordinate tap was verified to mis-focus (activeElement
          // stayed a DIV) and its aiInput reported success while writing
          // nothing — so the AI locates, the DOM setter writes.
          const written = await page.evaluate(({ key, value, label }) => {
            const query = [key, label, key + "*", label.replace(/ /g, "*")]
              .filter(Boolean)
              .map((q) => `[placeholder*="${q}" i], [aria-label*="${q}" i], input[name*="${q}" i]`)
              .join(", ");
            const el = document.querySelector(query);
            if (!el || el.type === "hidden") return null;
            const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
            set.call(el, value);
            // input-only dispatch — matches the extension's adapters; `change`
            // can make some ATS reset controlled inputs.
            el.dispatchEvent(new Event("input", { bubbles: true }));
            return el.value;
          }, { key: f.key, value: f.value, label: f.label });
          // The framework may normalize the value (e.g. phone +1-555 -> +1 555);
          // accept any non-empty result as a landed write and log it.
          log.push(
            written && written.trim().length > 0
              ? `filled ${f.key} => "${String(written).slice(0, 30)}"`
              : `fill MISS on ${f.key} (selector matched nothing or rejected)`
          );
        } catch (e) {
          log.push(`fill failed (${f.key}): ${String(e.message).slice(0, 70)}`);
        }
      }
    }

    // Some forms request a verification code mid-form (it arrives by email as
    // the form is filled). SPEC Gmail hook — fill it if the page asks.
    await tryFillVerificationCode(agent, page, log);

    // Verify what actually landed in the DOM (vision reads back).
    const readback = await agent.aiQuery(
      "Report the current value of the name and email inputs as a list, e.g. Name: X, Email: Y. If empty, say EMPTY."
    );
    const readbackText = Array.isArray(readback) ? readback.join(", ") : typeof readback === "object" ? JSON.stringify(readback) : String(readback);
    log.push(`readback: ${readbackText.slice(0, 200)}`);

    // Submit is gated: only when the profile explicitly enables it (prepare-only
    // default). Double-check — never submit to a do-not-apply domain (already
    // blocked pre-launch, this is the second wall).
    if (profile.submit === true && !profile.doNotApplyDomains?.some((d) => job.url.includes(d))) {
      const submitBtn = await agent.aiQuery(
        "Is there a submit/apply button for this application form visible? Reply exactly YES or NO."
      );
      if (/yes/i.test(String(submitBtn))) {
        // The submit button is often below the fold on long application forms —
        // scroll to the bottom first so the vision model can actually see it.
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await new Promise((r) => setTimeout(r, 1500));
        await agent.aiAction("click the submit/apply button that submits this application (the main one, not a secondary link)");
        log.push("submit: clicked");
        await new Promise((r) => setTimeout(r, 4000));
        const afterSubmit = await agent.aiQuery(
          "Did the form submit successfully (e.g. success page, confirmation, redirect away from the form, or Thank-you)? Reply YES or NO."
        );
        log.push(`submit-confirmed: ${String(afterSubmit).slice(0, 60)}`);
        if (/yes/i.test(String(afterSubmit))) {
          log.push("application SUBMITTED");
          return { ok: true, submitted: true, log };
        }
        // Post-submit verification wall: some ATS email a code to continue.
        // Fill it from the inbox, wait for the redirect, re-confirm once.
        if (await tryFillVerificationCode(agent, page, log)) {
          await new Promise((r) => setTimeout(r, 4000));
          const afterCode = await agent.aiQuery(
            "Did the application submit successfully after the code was entered (success page, confirmation, redirect away from the form, or Thank-you)? Reply YES or NO."
          );
          log.push(`submit-confirmed-after-code: ${String(afterCode).slice(0, 60)}`);
          if (/yes/i.test(String(afterCode))) {
            log.push("application SUBMITTED (after verification code)");
            return { ok: true, submitted: true, log };
          }
        }
        log.push("submit clicked but outcome unclear — leaving drafted for human review");
      } else {
        log.push("no submit button found — leaving drafted");
      }
    } else {
      log.push("submit disabled (prepare-only mode) — stopped before final click");
    }

    return { ok: true, log };
  } catch (e) {
    log.push(`error: ${String(e.message || e).slice(0, 200)}`);
    return { ok: false, log };
  }
}

// Do-not-apply gate + daily cap (Phase 4 guardrails, non-negotiable).
// A submission sent to the user's CURRENT EMPLOYER is a career-ending bug;
// this gate blocks BEFORE any browser work happens for that domain.
function applyGuardrails(jobs, store, profile) {
  const blocked = new Set(
    (profile.doNotApplyDomains || [])
      .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
      .filter(Boolean)
  );
  const cap = Number(profile.dailyCap || process.env.JOBLY_DAILY_CAP || 5);
  const dayKey = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const appliedToday = Object.values(store.jobs).filter(
    (j) => j.agentAt?.slice(0, 10) === dayKey && j.status === "drafted"
  ).length;

  const allowed = [];
  const skipped = [];
  for (const job of jobs) {
    const domain = new URL(job.url).hostname.replace(/^www\./, "");
    if ([...blocked].some((b) => domain === b || domain.endsWith("." + b))) {
      job.status = "skipped";
      job.agentResult = { ok: false, blockReason: `do-not-apply: ${domain}` };
      skipped.push({ url: job.url.slice(0, 70), reason: `do-not-apply domain ${domain}` });
      continue;
    }
    if (allowed.length + appliedToday >= cap) {
      job.status = "skipped";
      job.agentResult = { ok: false, blockReason: `daily cap ${cap} reached` };
      skipped.push({ url: job.url.slice(0, 70), reason: `daily cap ${cap}` });
      continue;
    }
    allowed.push(job);
  }
  return { allowed, skipped };
}

async function runAgentOnce({ limit = 1, profile = {} } = {}) {
  configureAI();
  // The spawning endpoint passes JOBLY_RUN_ID so the UI can correlate; CLI
  // invocations (agent-runner.js by hand) fall back to a generated id.
  const runId = process.env.JOBLY_RUN_ID || `cli-${Date.now().toString(36)}`;
  const finishUnstarted = (note, extra = {}) => {
    runState.patch({ status: "done", note, current: null, finishedAt: new Date().toISOString(), ...extra });
    return { started: false, reason: note };
  };
  const store = loadStore();
  // v2: the spawning route passes the guardrail-filtered job list via env
  // (JOBLY_RUN_JOBS). When present, the child does NOT read or write the
  // JSON store — the parent persists outcomes to SQLite from the result.
  let pending;
  const externalJobs = process.env.JOBLY_RUN_JOBS
    ? JSON.parse(process.env.JOBLY_RUN_JOBS)
    : null;
  if (externalJobs) {
    pending = externalJobs.filter((j) => j.status === "pending" || !j.status);
  } else {
    pending = Object.values(store.jobs)
      .filter((j) => j.status === "pending")
      .sort((a, b) => (a.pulledAt < b.pulledAt ? 1 : -1))
      .slice(0, limit);
  }
  if (pending.length === 0) return finishUnstarted("no pending jobs in queue");

  // Guardrails run BEFORE any browser is launched. applyGuardrails mutates the
  // job objects (they're references into store.jobs) — one save persists all.
  const { allowed, skipped } = applyGuardrails(pending, store, profile);
  if (!externalJobs) saveStore(store); // v2: parent persists; child store untouched
  runState.patch({ skipped: skipped.map((s) => s.reason) });
  if (allowed.length === 0) {
    return finishUnstarted("all pending jobs blocked by guardrails", { skipped: skipped.map((s) => s.reason || s) });
  }

  // Live state: UI polls GET /api/jobly/agent/status and sees this.
  runState.initRun({ runId, total: allowed.length });
  runState.patch({
    recentLog: [
      `run ${runId} started: ${allowed.length} job(s), submit=${profile.submit === true ? "ON" : "OFF (prepare-only)"}`,
    ],
  });

  const port = 9333;
  const browser = await launchChrome(port);
  const results = [];
  try {
    const [page] = await browser.pages();
    const agent = new PuppeteerAgent(page);
    for (let i = 0; i < allowed.length; i++) {
      const job = allowed[i];
      runState.patch({
        current: { index: i + 1, title: job.title, company: job.company, url: job.url },
      });
      const outcome = await processJob(agent, page, job, profile);
      // Status truth table: skipped = no form, applied = submit confirmed,
      // drafted = filled but not submitted (prepare-only / unclear outcome),
      // failed = the run errored on this job. A failure must never masquerade
      // as a successful draft — it needs human eyes.
      const newStatus = outcome.noForm
        ? "skipped"
        : outcome.submitted
          ? "applied"
          : outcome.ok
            ? "drafted"
            : "failed";
      Object.assign(job, { status: newStatus, agentResult: outcome, agentAt: new Date().toISOString() });
      if (!externalJobs) saveStore(store);
      results.push({ url: job.url.slice(0, 80), ok: outcome.ok, status: newStatus, log: outcome.log.slice(0, 6) });
      runState.patch({
        done: i + 1,
        current: null,
        results: [{ ...results[results.length - 1], title: job.title.slice(0, 120) }],
      });
    }
    await agent.destroy();
  } finally {
    await browser.close().catch(() => {});
  }
  runState.patch({ status: "done", current: null, finishedAt: new Date().toISOString() });
  return { started: true, processed: results, skipped };
}

module.exports = { runAgentOnce };