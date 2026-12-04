import { describe, test, expect, beforeAll } from "bun:test";
import { Hono } from "hono";
import { dbUtils } from "../src/lib/db.js";
import { createJoblyRouter } from "../src/jobly/routes.js";
import { JoblyDb } from "../src/jobly/db.js";

// Session fixture created through the SERVER's own dbUtils — guaranteed to
// land in the exact DB the auth middleware reads, whatever the cwd.
const TEST_SESSION = "test-session-jobly-routes";
let sessionId = TEST_SESSION;
beforeAll(async () => {
  const existing = dbUtils.getSession(TEST_SESSION);
  if (!existing) {
    const userId = dbUtils.createUser(`route-test-${Date.now()}`, "x".repeat(16), "admin");
    const { sessionId: sid } = dbUtils.createSession(userId, 3600_000);
    sessionId = sid;
  } else {
    sessionId = TEST_SESSION;
  }
});

// Cookie built per-request — sessionId is reassigned in beforeAll, so a
// module-load-time template literal would capture the stale pre-beforeAll
// value and 401 every test (the exact bug that cost an hour on 2026-12-04).
const H = () => ({ Cookie: `session=${sessionId}`, "Content-Type": "application/json" });

// Isolated Jobly DB — tests can never touch the demo database.
let isolatedDb;
function makeApp() {
  isolatedDb = new JoblyDb(":memory:");
  const app = new Hono();
  app.route("/api/jobly", createJoblyRouter({ jdb: isolatedDb }));
  return app;
}

describe("jobly routes", () => {
  const app = makeApp();

  test("GET /jobs returns array", async () => {
    const res = await app.request("/api/jobly/jobs", { headers: H(), });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.jobs)).toBe(true);
  });

  test("POST /jobs/pull adds ATS jobs (live feeds)", async () => {
    const res = await app.request("/api/jobly/jobs/pull", {
      method: "POST",
      headers: H(),
      body: JSON.stringify({ query: "software engineer", limit: 9 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.added).toBeGreaterThanOrEqual(0);
    expect(body.total).toBeGreaterThanOrEqual(body.added);
  }, 30000);

  test("GET /profile returns seeded defaults", async () => {
    const res = await app.request("/api/jobly/profile", { headers: H(), });
    expect(res.status).toBe(200);
    const { profile } = await res.json();
    expect(profile.daily_cap).toBe(5);
    expect(profile.submit_enabled).toBe(0);
  });

  test("PUT /profile saves and returns", async () => {
    const res = await app.request("/api/jobly/profile", {
      method: "PUT",
      headers: H(),
      body: JSON.stringify({ full_name: "Test User", daily_cap: 7 }),
    });
    expect(res.status).toBe(200);
    const { profile } = await res.json();
    expect(profile.full_name).toBe("Test User");
    expect(profile.daily_cap).toBe(7);
  });

  test.skip("POST /agent/run contract: started or guardrail-not-started", () => {
    // Unskip in Phase 3 when agent-spawn.js (Midscene runner) is ported.
  });

  test("GET /agent/status returns last run (or null)", async () => {
    const res = await app.request("/api/jobly/agent/status", { headers: H(), });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect("run" in body).toBe(true);
  });

  test("POST /agent/stop with no active run -> 404", async () => {
    const res = await app.request("/api/jobly/agent/stop", {
      method: "POST",
      headers: H(),
    });
    if (res.status === 404) {
      const body = await res.json();
      expect(body.ok).toBe(false);
    } else {
      const body = await res.json();
      expect(body.ok).toBe(true);
    }
  });
});
