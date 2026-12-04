// Jobly v2 — ATS feed pullers. Ported from jobly v1 (endpoints/jobly.js),
// behavior-identical: per-family budgets, token matching, interleaved output.
// All three ATS APIs are free and keyless — $0 budget impact.

// Direct application-form sources. Job Pond feeds are mostly off-site boards;
// the agent can only fill forms, so these ATSes are the real supply.
export const ATS_COMPANIES = {
  greenhouse: [
    "gitlab", "stripe", "airbnb", "datadog", "notion", "vercel", "dropbox",
    "pinterest", "mongodb", "canonical", "automattic", "shopify",
    "reddit", "cloudflare", "hashicorp", "elastic", "databricks", "snowflake",
    "instacart", "coinbase", "duolingo", "discord", "robinhood", "figma",
    "asana", "spacex", "tesla", "samsara", "brex", "chime",
  ],
  ashby: [
    "linear", "anthropic", "openai", "claude", "perplexity", "cursor",
    "replit", "supabase", "vercel", "notion", "stripe", "intercom",
    "deel", "ghost", "calcom", "resend", "v0", "elevenlabs", "runway",
  ],
  lever: ["box", "pitch", "squarespace", "hopin", "gong", "wiz"],
};

export function queryTokens(query) {
  return String(query || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

// Fetch ATS application-form jobs matching the query. These URLs are the
// ones the Midscene agent can actually fill (inline forms, not off-site).
export async function pullFromAts(query, limit) {
  const tokens = queryTokens(query);
  const matches = [];
  // Separate budget per ATS family so a fast/verbose board (Greenhouse has
  // ~30 companies x hundreds of roles) can't starve the others out of the
  // shared limit. Each family gets its own slice of `limit`.
  const perFamily = Math.max(1, Math.floor(limit / 3));
  const famBuckets = { greenhouse: [], ashby: [], lever: [] };

  function pushMatches(family, company, title, url) {
    if (tokens.length && !tokens.every((t) => title.toLowerCase().includes(t))) return;
    const bucket = famBuckets[family];
    if (bucket.length >= perFamily) return;
    bucket.push({
      url,
      title: title.trim().slice(0, 160),
      company,
      source: `ats:${family}`,
    });
  }

  await Promise.allSettled([
    // Greenhouse: public board API -> embed application form (the fillable page)
    ...ATS_COMPANIES.greenhouse.map(async (company) => {
      try {
        const res = await fetch(
          `https://boards-api.greenhouse.io/v1/boards/${company}/jobs?content=false`,
          { signal: AbortSignal.timeout(15000) }
        );
        if (!res.ok) return;
        const body = await res.json();
        for (const j of body.jobs || []) {
          pushMatches(
            "greenhouse",
            company,
            j.title,
            `https://job-boards.greenhouse.io/embed/job_app?for=${company}&token=${j.id}`
          );
        }
      } catch {
        /* board unavailable — skip */
      }
    }),
    // Ashby: posting API -> direct application URL
    ...ATS_COMPANIES.ashby.map(async (company) => {
      try {
        const res = await fetch(
          `https://api.ashbyhq.com/posting-api/job-board/${company}`,
          { signal: AbortSignal.timeout(15000) }
        );
        if (!res.ok) return;
        const body = await res.json();
        for (const j of body.jobs || []) {
          pushMatches("ashby", company, j.title, j.jobUrl);
        }
      } catch {
        /* skip */
      }
    }),
    // Lever: posting API (only active for boards still on Lever)
    ...ATS_COMPANIES.lever.map(async (company) => {
      try {
        const res = await fetch(
          `https://api.lever.co/v0/postings/${company}?mode=json`,
          { signal: AbortSignal.timeout(15000) }
        );
        if (!res.ok) return;
        const body = await res.json();
        const jobs = Array.isArray(body) ? body : body.postings || [];
        for (const j of jobs) {
          pushMatches("lever", company, j.text, j.hostedUrl);
        }
      } catch {
        /* skip */
      }
    }),
  ]);

  // Interleave families for variety instead of greenhouse-first ordering.
  const out = [];
  for (let i = 0; i < perFamily; i++) {
    for (const fam of ["greenhouse", "ashby", "lever"]) {
      if (famBuckets[fam][i]) out.push(famBuckets[fam][i]);
    }
  }
  return out.slice(0, limit);
}
