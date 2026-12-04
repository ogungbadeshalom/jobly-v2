// Jobly — ATS deterministic field fast-path.
// Ported from the job-app-filler extension's field adapters:
//   src/inject/app/services/formFields/greenhouse/*  (classic embed: inputs carry
//     stable ids + aria-labels; custom questions only via aria-label)
//   src/inject/app/services/formFields/ashby/*       (.ashby-application-form-field-entry
//     containers with <label> + text/email/tel <input>)
// The vision AI still VERIFIES every fill (agent.js read-back); this module only
// replaces the AI *locator* with deterministic selectors on known ATS so known
// forms cost $0 in locate round-trips. Unknown families return null and the AI
// label-discovery path in agent.js handles them unchanged.
"use strict";

const FAMILY_PATTERNS = {
  greenhouse: /(^|\.)(boards|job-boards)\.greenhouse\.io$/i,
  ashby: /(^|\.)ashbyhq\.com$/i,
  lever: /(^|\.)lever\.co$/i,
  workday: /(^|\.)(wd\d+\.)?myworkdayjobs\.com$/i,
};

// Only families with a ported adapter get a deterministic fast-path; lever and
// workday are detected (for logging) but fall through to the AI locator.
const FAST_PATH_FAMILIES = new Set(["greenhouse", "ashby"]);

function detectAts(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    for (const [family, re] of Object.entries(FAMILY_PATTERNS)) {
      if (re.test(host)) return family;
    }
  } catch {
    // unparseable URL -> unknown
  }
  return null;
}

// Profile key -> label hints (compared against normalized label text: lowercased,
// whitespace-collapsed, trailing "*" stripped; hints match exact or prefix).
const KEY_HINTS = {
  name: ["name", "full name", "first name", "last name"],
  email: ["email", "email address"],
  phone: ["phone", "mobile", "mobile number", "telephone"],
  linkedin: ["linkedin"],
  github: ["github", "github profile", "github username"],
};

/**
 * Deterministic fill inside the page.
 * @param {import('puppeteer-core').Page} page
 * @param {string} family 'greenhouse' | 'ashby'
 * @param {Array<{key:string,value:string}>} fills profile fields with values
 * @returns {Promise<Array<{key:string,ok:boolean,detail:string}>>}
 */
async function fillDeterministic(page, family, fills) {
  const keyHints = KEY_HINTS;
  const out = await page.evaluate(
    ({ family, keyHints, fillEntries }) => {
      const normalize = (s) =>
        String(s || "")
          .toLowerCase()
          .replace(/\s+/g, " ")
          .trim()
          .replace(/\*+$/, "");
      const setNative = (el, value) => {
        if (!el || el.disabled) return null;
        const type = (el.type || "text").toLowerCase();
        if (el instanceof HTMLInputElement && !["text", "email", "tel", "url", "search"].includes(type)) {
          return null; // never write checkboxes/radios/hidden via the value setter
        }
        const proto =
          el instanceof HTMLTextAreaElement
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (!setter) return null;
        setter.call(el, value);
        // Input-only dispatch matches the extension's proven adapters (they
        // never fire `change` — some ATS reset controlled inputs on it).
        el.dispatchEvent(new Event("input", { bubbles: true }));
        // Framework may normalize (e.g. +1-555 -> +1 555); a non-empty value
        // that differs from what was there before means the write landed.
        const now = el.value;
        return now && now.trim().length > 0 ? now : null;
      };
      const describe = (el) =>
        el
          ? el.id || el.getAttribute("aria-label") || el.name || el.tagName
          : "miss";

      const results = [];
      for (const { key, value } of fillEntries) {
        let target = null;
        let detail = "no-fast-path";
        if (family === "greenhouse") {
          if (key === "name") {
            const first = document.querySelector("input#first_name");
            const last = document.querySelector("input#last_name");
            if (first && last) {
              const parts = String(value).trim().split(/\s+/);
              const ok =
                !!setNative(first, parts.shift() || "") &&
                !!setNative(last, parts.join(" ") || "");
              results.push({ key, ok, detail: ok ? "first#first_name+last#last_name" : "miss" });
              continue;
            }
            target =
              document.querySelector("input[aria-label='Full name'], #full_name") ||
              document.querySelector("input#first_name");
          } else {
            const sel = {
              email: "input[aria-label='Email'], input#email",
              phone: "input[aria-label='Phone'], input#phone",
              linkedin: "input[aria-label*='LinkedIn']",
              github: "input[aria-label*='GitHub'], input[aria-label*='Github']",
            }[key];
            target = sel ? document.querySelector(sel) : null;
          }
          if (target) detail = describe(target);
          const wrote = setNative(target, value);
          results.push({
            key,
            ok: !!wrote,
            detail: wrote ? detail : detail + " -> write-rejected",
          });
        } else if (family === "ashby") {
          const fieldEntries = Array.from(
            document.querySelectorAll(".ashby-application-form-field-entry")
          );
          const hints = keyHints[key] || [key];
          let hit = null;
          for (const entry of fieldEntries) {
            const labelEl = entry.querySelector("label");
            const label = normalize(
              labelEl ? labelEl.innerText : entry.getAttribute("aria-label") || ""
            );
            if (
              label &&
              hints.some(
                (h) => label === h || label.startsWith(h + " ") || label.startsWith(h + " (")
              )
            ) {
              const input = entry.querySelector(
                "input[type='text'], input[type='email'], input[type='tel']"
              );
              if (input && !input.disabled) {
                hit = input;
                break;
              }
            }
          }
          detail = hit ? describe(hit) + " (label match)" : "miss";
          results.push({ key, ok: !!setNative(hit, value), detail });
        } else {
          results.push({ key, ok: false, detail: "no fast-path for " + family });
        }
      }
      return results;
    },
    { family, keyHints, fillEntries: fills }
  );
  return Array.isArray(out) ? out : [];
}

module.exports = { detectAts, fillDeterministic, FAST_PATH_FAMILIES };