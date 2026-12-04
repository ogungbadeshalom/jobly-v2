import { describe, test, expect, beforeAll } from "bun:test";
import { Hono } from "hono";
import { dbUtils } from "../src/lib/db.js";
import { createJoblyRouter } from "../src/jobly/routes.js";
import { JoblyDb } from "../src/jobly/db.js";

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
  console.log("BEFOREALL: sessionId:", sessionId.slice(0, 12), "lookup:", !!dbUtils.getSession(sessionId));
});

describe("mirror of routes test", () => {
  const isolatedDb = new JoblyDb(":memory:");
  const app = new Hono();
  app.route("/api/jobly", createJoblyRouter({ jdb: isolatedDb }));

  test("GET /jobs", async () => {
    const res = await app.request("/api/jobly/jobs", {
      headers: { Cookie: `session=${sessionId}` },
    });
    console.log("PROBE5: GET /jobs status", res.status, "body", (await res.text()).slice(0, 100));
    expect(res.status).toBe(200);
  });
});
