// Jobly — Gmail verification-code hook (SPEC "Data & accounts": the user
// connects their OWN Gmail via app password so verification codes arrive in
// the mailbox the applications were sent from — a shared mailbox can't work).
//
// What this module does:
//   - stores the Gmail+app-password config next to the queue file (env
//     JOBLY_GMAIL_FILE; the packaged app points it into userData),
//   - polls INBOX read-ONLY (never mutates mailbox state — no seen flags,
//     no moves) for recent messages containing a verification code,
//   - extracts the newest code (6-digit anywhere, or 4-8 digits next to a
//     verification keyword) so the agent can complete an OTP step mid-form
//     and the UI can show the user what arrived.
//
// The password is NEVER returned by any endpoint (masked everywhere, kept
// only in the local config file — single-user local app, same threat model
// as the queue file itself).
"use strict";

const { ImapFlow } = require("imapflow");
const fs = require("fs");
const path = require("path");

const CONFIG_PATH =
  process.env.JOBLY_GMAIL_FILE ||
  path.join(__dirname, "..", "storage", "jobly-gmail.json");

const HOST = "imap.gmail.com";
const PORT = 993;

// ---- config file (same pattern as run-state: atomic tmp+rename) ----

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = CONFIG_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

function isConfigured() {
  const c = loadConfig();
  return !!(c.user && c.appPassword);
}

// badeshalom@gmail.com -> bade***@gmail.com — enough to confirm which
// account is connected, without echoing anything credential-like.
function maskUser(user) {
  const str = String(user || "");
  const at = str.indexOf("@");
  if (at <= 0) return "***";
  const local = str.slice(0, at);
  const masked = local.length <= 4 ? local[0] + "***" : local.slice(0, 4) + "***";
  return `${masked}${str.slice(at)}`;
}

// ---- IMAP access (serialized: one live connection at a time) ----

let queue = Promise.resolve();
function serialize(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function openClient() {
  const cfg = loadConfig();
  const client = new ImapFlow({
    host: HOST,
    port: PORT,
    secure: true,
    auth: { user: cfg.user, pass: cfg.appPassword },
    logger: false, // don't echo credentials to logs
  });
  await client.connect();
  return client;
}

// ---- code extraction ----

// "verification", "one-time", "otp", "passcode", "2fa" — the words that mark
// a number as a code with high confidence. Bare "code"/"pin" is weaker (ads:
// "promo code", receipts: "confirmation code"), so it only unlocks 6-digit
// hits, never the 4-8 digit window.
const STRONG_RE =
  /(verif|one[\s-]?time|otp|passcode|two[\s-]?factor|\b2fa\b|security code|authenticat|sign[\s-]?in code|login code|confirmation code)/i;
const WEAK_RE = /(\bcode\b|\bpin\b|confirm|sign[\s-]?in|login|security)/i;
// Senders that never carry app verification codes — marketing/receipts only.
const JUNK_FROM = /@github\.com|temu|opay/i;

function extractCodes(subject, body, from) {
  const haystack = `${subject}\n${body}`;
  if (JUNK_FROM.test(String(from || ""))) return [];
  const strong = STRONG_RE.test(haystack);
  if (!strong && !WEAK_RE.test(haystack)) return []; // nothing code-like at all
  const found = [];
  // 6-digit numbers are the near-universal OTP format — accept anywhere in a
  // code-sounding message.
  for (const m of haystack.matchAll(/\b(\d{6})\b/g)) found.push({ code: m[1], score: strong ? 2 : 1 });
  // 4-8 digit numbers only when strong verification language sits right next
  // to them; skip 4-digit years.
  for (const m of haystack.matchAll(/\b(\d{4,8})\b/g)) {
    if (/^20\d{2}$/.test(m[1])) continue;
    const around = haystack.slice(Math.max(0, m.index - 120), m.index + 15);
    if (STRONG_RE.test(around)) found.push({ code: m[1], score: 2 });
  }
  const seen = new Map();
  for (const f of found) {
    const prev = seen.get(f.code);
    if (!prev || prev.score < f.score) seen.set(f.code, f);
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

// Strip HTML to plain text for scanning (IMAP text parts can be tiny when
// the readable content lives in the html alternative).
function toText(buf) {
  if (!buf) return "";
  let s = buf.toString("utf8");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
       .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&#\d+;/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function decodePart(buf, encoding) {
  const enc = String(encoding || "").toLowerCase();
  if (enc.includes("base64")) {
    const s = buf.toString("utf8").replace(/\s+/g, "");
    if (!BASE64_RE.test(s)) return buf.toString("utf8");
    try {
      return Buffer.from(s, "base64").toString("utf8");
    } catch {
      return buf.toString("utf8");
    }
  }
  if (enc.includes("quoted-printable")) {
    return buf
      .toString("utf8")
      .replace(/=\r?\n/g, "")
      .replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return buf.toString("utf8");
}

// Minimal MIME walker for a full RFC822 message: returns the text/plain body
// (fallback: text/html) with attachments skipped. Gmail multipart nesting is
// handled by recursing into parts; imapflow can't fetch the 'html' named part
// ("Command failed"), so we parse the raw source instead.
function parseMimeText(source) {
  const raw = Buffer.isBuffer(source) ? source.toString("utf8") : String(source || "");
  const crlf = raw.startsWith("\r\n") || /^(?:[^\r]+\r?\n)*\r?\n/m.test(raw);
  const sep = raw.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const idx = raw.indexOf(sep);
  if (idx < 0) return decodePart(raw, "").trim();
  const headers = raw.slice(0, idx);
  const body = raw.slice(idx + sep.length);
  const hdr = (name) => {
    const re = new RegExp("^" + name + "\\s*:\\s*([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)", "im");
    const m = headers.match(re);
    return m ? m[1].trim() : "";
  };
  const type = hdr("content-type").toLowerCase();
  const encoding = hdr("content-transfer-encoding");
  const dispo = hdr("content-disposition").toLowerCase();
  if (dispo.includes("attachment")) return "";
  const boundary = type.match(/boundary="?([^";\r\n]+)"?/i);
  if (boundary) {
    const b = boundary[1];
    const parts = body.split(new RegExp("--" + b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:--)?[ \\t]*\\r?\\n"));
    let plain = "";
    let html = "";
    for (const part of parts) {
      if (!part.trim() || part.trim() === "--") continue;
      const t = parseMimeText(part);
      // give nested plain text priority, but remember the first html
      if (t) {
        if (/^text\/html/i.test(hdrOf(part))) {
          if (!html) html = t;
        } else if (!plain) {
          plain = t;
        }
      }
    }
    return plain || html;
  }
  if (!type.startsWith("text/")) return ""; // attachments/other — skip
  return decodePart(body, encoding).trim();
}

function hdrOf(partSource) {
  const sep = partSource.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const idx = partSource.indexOf(sep);
  const headers = idx < 0 ? partSource : partSource.slice(0, idx);
  const m = headers.match(/^content-type\s*:\s*([^\r\n;]+)/im);
  return m ? m[1].trim().toLowerCase() : "";
}

// Scan the last `minutes` of INBOX for verification codes. Newest first.
// Returns { configured, codes: [{code, from, subject, date, snippet}], lastCheck, error }
async function fetchCodes({ minutes = 45, limit = 15 } = {}) {
  const n = Number(minutes) || 45;
  if (!isConfigured()) return { configured: false, codes: [] };
  const cap = Math.min(Math.max(Number(limit) || 15, 1), 30);

  // IMAP SINCE is date-granular (whole days) — search one day earlier and
  // filter by real timestamp client-side so a 45-min window is exact.
  const fetchSince = new Date(Date.now() - (n + 24 * 60) * 60 * 1000);
  const floorTs = Date.now() - n * 60 * 1000;

  return serialize(async () => {
    let client = null;
    const meta = { configured: true, lastCheck: new Date().toISOString(), error: null };
    try {
      client = await openClient();
      // readOnly: true — never mark messages seen or change mailbox state.
      await client.mailboxOpen("INBOX", true);
      const seqs = await client.search({ since: fetchSince }, { uid: true });
      const uids = seqs.slice(-Math.min(seqs.length, 80)).reverse(); // newest last -> first
      const codes = [];
      for (const uid of uids) {
        if (codes.length >= cap) break;
        let msg;
        try {
          // Fetch the full raw message and MIME-walk it ourselves: imapflow's
          // named 'html' body part errors ("Command failed"), and reading the
          // source gives us both text/plain and text/html alternatives.
          msg = await client.fetchOne(uid, { envelope: true, source: true }, { uid: true });
        } catch {
          continue; // race with a delete — skip
        }
        const env = msg.envelope || {};
        const date = env.date ? new Date(env.date).getTime() : 0;
        if (date && date < floorTs) continue; // outside the exact window
        const subject = String(env.subject || "");
        const body = toText(parseMimeText(msg.source));
        const fromArr = Array.isArray(env.from) ? env.from : [];
        const from = String((fromArr[0] && (fromArr[0].name || fromArr[0].address)) || "").slice(0, 80);
        const found = extractCodes(subject, body.slice(0, 12000), from);
        if (found.length === 0) continue;
        codes.push({
          code: found[0].code,
          score: found[0].score,
          from,
          subject: subject.slice(0, 120),
          date: env.date ? env.date.toISOString() : null,
          snippet: body.slice(0, 140),
        });
      }
      // Strong-language hits first, then newest — the agent wants the code
      // most likely to be a real verification, not the most recent marketing.
      codes.sort((a, b) => (b.score || 0) - (a.score || 0) || (a.date < b.date ? 1 : -1));
      if (codes.length) meta.lastCodeAt = codes[0].date || new Date().toISOString();
      return { ...meta, codes };
    } catch (e) {
      meta.error = String(e.message || e).slice(0, 200);
      return { ...meta, codes: [] };
    } finally {
      if (client) await client.logout().catch(() => {});
    }
  });
}

// Login + open INBOX once — the "Save & Test" round-trip. Never returns the
// password (or the raw error, which may echo it — Gmail auth failures are
// generic, but truncate anyway).
async function testConnection() {
  const cfg = loadConfig();
  if (!cfg.user || !cfg.appPassword)
    return { ok: false, error: "no Gmail config saved" };
  return serialize(async () => {
    let client = null;
    try {
      client = await openClient();
      const lock = await client.mailboxOpen("INBOX", true);
      return { ok: true, inboxTotal: lock.exists, messages: lock.exists };
    } catch (e) {
      const msg = String(e.message || e);
      // imapflow's auth failures are generically "Command failed" — turn the
      // most common misconfig (bad app password / IMAP disabled) into a hint.
      const friendly = /command failed|invalid|auth|login|credentials|user|password/i.test(msg)
        ? "IMAP login refused — check the Gmail address and 16-char app password (no spaces), and confirm IMAP is enabled in Gmail settings (Settings → Forwarding and POP/IMAP → Enable IMAP)."
        : msg;
      return { ok: false, error: friendly.slice(0, 200) };
    } finally {
      if (client) await client.logout().catch(() => {});
    }
  });
}

// ---- endpoint-facing API ----

function status() {
  const c = loadConfig();
  return {
    configured: !!(c.user && c.appPassword),
    user: c.user ? maskUser(c.user) : null,
    updatedAt: c.updatedAt || null,
    lastCheck: c.lastCheck || null,
    lastCodeAt: c.lastCodeAt || null,
    lastError: c.lastError || null,
  };
}

async function saveCreds({ user, appPassword }) {
  const u = String(user || "").trim();
  const pw = String(appPassword || "");
  if (!u || !/@/.test(u)) throw new Error("a valid Gmail address is required");
  const cur = loadConfig();
  if (!pw) throw new Error("the Gmail app password is required");
  // If the UI echoed back the mask, keep what we already have.
  const finalPw = pw.includes("*") && cur.appPassword ? cur.appPassword : pw;
  const cfg = { ...cur, user: u, appPassword: finalPw, updatedAt: new Date().toISOString() };
  saveConfig(cfg);
  const t = await testConnection();
  // Persist the health snapshot so status() shows it after a restart.
  saveConfig({ ...cfg, lastCheck: new Date().toISOString(), lastError: t.ok ? null : t.error });
  return { ok: t.ok, user: maskUser(u), tested: t.ok, error: t.ok ? null : t.error };
}

function clearCreds() {
  saveConfig({ clearedAt: new Date().toISOString() });
  return { ok: true };
}

module.exports = {
  CONFIG_PATH,
  isConfigured,
  maskUser,
  extractCodes,
  parseMimeText,
  fetchCodes,
  testConnection,
  status,
  saveCreds,
  clearCreds,
};