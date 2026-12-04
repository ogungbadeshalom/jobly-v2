import { test, expect } from "bun:test";
import { Hono } from "hono";
import { ensureSession } from "../src/middleware/auth.js";
import { dbUtils } from "../src/lib/db.js";

test("debug ensureSession in bun test", async () => {
  const userId = dbUtils.createUser(`probe-es-${Date.now()}`, "x".repeat(16), "admin");
  const { sessionId } = dbUtils.createSession(userId, 3600_000);

  const app = new Hono();
  app.use("/api/*", ensureSession);
  app.get("/api/probe", (c) => c.json({ ok: true, user: c.get("user") }));
  const res = await app.request("/api/probe", {
    headers: { Cookie: `session=${sessionId}` },
  });
  console.log("PROBE4: status", res.status, "body", (await res.text()).slice(0, 120));

  // Also inline: replicate ensureSession's exact steps
  const { getCookie } = await import("hono/cookie");
  const fakeCtx = { header: () => sessionId ? `session=${sessionId}` : null, req: { header: { get: () => `session=${sessionId}` } } };
  // Simpler: just report what we know
  console.log("PROBE4: created session", sessionId.slice(0, 8), "user", userId);
  expect(res.status).toBe(200);
});
