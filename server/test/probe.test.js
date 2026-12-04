import { test, expect } from "bun:test";
import { Hono } from "hono";
import { dbUtils } from "../src/lib/db.js";

test("debug dual db view", async () => {
  let created = null, createErr = null;
  try {
    const userId = dbUtils.createUser(`probe-${Date.now()}`, "x".repeat(16), "admin");
    const { sessionId } = dbUtils.createSession(userId, 3600_000);
    created = sessionId;
  } catch (e) {
    createErr = e.message;
  }

  const app = new Hono();
  app.get("/probe", (c) => {
    try {
      const files = dbUtils.db
        ? dbUtils.db.prepare("PRAGMA database_list").all().map((f) => f.file)
        : ["dbUtils.db not exposed"];
      const lookup = created ? !!dbUtils.getSession(created) : null;
      const userCount = (() => {
        try { return dbUtils.getUserCount(); } catch (e) { return `err: ${e.message}`; }
      })();
      return c.json({ created, createErr, dbFiles: files, lookup, userCount });
    } catch (e) {
      return c.json({ handlerErr: e.message });
    }
  });
  const res = await app.request("/probe");
  const body = await res.json();
  console.log("PROBE3:", JSON.stringify(body));
  expect(true).toBe(true);
});
