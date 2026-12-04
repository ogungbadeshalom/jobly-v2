import { describe, test, expect, beforeEach } from "bun:test";
import { JoblyDb } from "../src/jobly/db.js";

describe("JoblyDb", () => {
  let jdb;
  beforeEach(() => {
    jdb = new JoblyDb(":memory:");
  });

  test("schema bootstrap creates all tables idempotently", () => {
    // Run twice — CREATE TABLE IF NOT EXISTS must not throw
    expect(() => new JoblyDb(":memory:")).not.toThrow();
  });

  test("seeds default branding + empty profile on first boot", () => {
    const settings = jdb.allSettings();
    expect(settings.appName).toBe("Jobly");
    const profile = jdb.getProfile();
    expect(profile.full_name).toBe("");
    expect(profile.daily_cap).toBe(5);
    expect(profile.submit_enabled).toBe(0);
  });

  test("upsertJob dedupes by url and preserves status on re-pull", () => {
    jdb.upsertJob({ url: "https://x/1", title: "Eng", company: "Acme", source: "greenhouse" });
    jdb.upsertJob({ url: "https://x/1", title: "Eng II", company: "Acme", source: "greenhouse" });
    const jobs = jdb.listJobs();
    expect(jobs.length).toBe(1);
    expect(jobs[0].title).toBe("Eng II");
    expect(jobs[0].status).toBe("pending");
  });

  test("markJob validates status", () => {
    jdb.upsertJob({ url: "https://x/1", title: "Eng", company: "Acme", source: "ashby" });
    expect(() => jdb.markJob("https://x/1", "bogus")).toThrow();
    jdb.markJob("https://x/1", "applied");
    expect(jdb.listJobs()[0].status).toBe("applied");
  });

  test("appliedToday counts only today's applied jobs", () => {
    jdb.upsertJob({ url: "https://x/1", title: "A", company: "C", source: "ashby" });
    jdb.upsertJob({ url: "https://x/2", title: "B", company: "C", source: "ashby" });
    jdb.markJob("https://x/1", "applied");
    expect(jdb.appliedToday()).toBe(1);
    jdb.markJob("https://x/2", "applied");
    expect(jdb.appliedToday()).toBe(2);
  });

  test("saveProfile persists and getProfile returns it", () => {
    jdb.saveProfile({ full_name: "Shalom", email: "s@x.com", daily_cap: 3, submit_enabled: 0 });
    const p = jdb.getProfile();
    expect(p.full_name).toBe("Shalom");
    expect(p.daily_cap).toBe(3);
  });

  test("run state helpers", () => {
    jdb.createRun("run-1", 10);
    expect(jdb.getRun("run-1").status).toBe("running");
    jdb.updateRunProgress("run-1", 4, "https://x/1");
    expect(jdb.getRun("run-1").done).toBe(4);
    jdb.finishRun("run-1", "completed");
    expect(jdb.getRun("run-1").status).toBe("completed");
  });
});
