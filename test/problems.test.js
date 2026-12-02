import { describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear, envSecrets, logEntry, problemEvent, problemsOf, raise, redact, stoppedReason, tailLines } from "../herdr-app/mods/usage-queue/problems.js";
import { expiredLogs, LOG_KEEP_MS } from "../herdr-app/mods/usage-queue/cleanup.js";

// The store runs against a real folder; the host's file calls are plain fs.
const home = mkdtempSync(join(tmpdir(), "uq-problems-"));
const { readFile, writeFile } = await import("node:fs/promises");
mock.module("herdr", () => ({
  appHome: () => home,
  home: () => home,
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  setShared: () => {},
  shared: () => undefined,
  readTextFile: async (path) => { try { return await readFile(path, "utf8"); } catch { return null; } },
  writeTextFile: async (path, text) => { await writeFile(path, text); },
}));
const store = await import("../herdr-app/mods/usage-queue/store.js");
const { statusOf, summarize, summaryLines } = await import("../herdr-app/mods/usage-queue/cli.js");
const { readJob } = await import("../herdr-app/mods/usage-queue/queue.js");

const events = () => {
  const dir = join(home, "usage-queue", "history");
  return existsSync(dir) ? require("node:fs").readdirSync(dir).flatMap((f) =>
    readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))) : [];
};

describe("redact", () => {
  test("blanks tokens, bearer headers, URL credentials and secret-named values", () => {
    const text = [
      "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "Authorization: Bearer abc.def-ghi_jklmnop",
      "remote https://user:hunter2pass@github.com/x/y.git",
      "GH_TOKEN=notatoken123 and api_key: \"s3cr3tvalue\"",
      "key sk-abcdefghijklmnopqrstuv, AKIAABCDEFGHIJKLMNOP",
    ].join("\n");
    const out = redact(text);
    for (const secret of ["ghp_abc", "abc.def-ghi", "hunter2pass", "notatoken123", "s3cr3tvalue", "sk-abcdef", "AKIAABCDEF"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("github.com/x/y.git");
  });

  test("blanks the values of secret-looking environment variables wherever they appear", () => {
    const secrets = envSecrets({ MY_SECRET: "plainvalue99", PATH: "/usr/bin", GH_TOKEN: "x" });
    expect(secrets).toEqual(["plainvalue99"]);
    expect(redact("it said plainvalue99 twice: plainvalue99", secrets)).toBe("it said [redacted] twice: [redacted]");
  });

  test("leaves ordinary text alone", () => {
    expect(redact("gh pr view 12: exited with code 1: not found")).toBe("gh pr view 12: exited with code 1: not found");
  });

  test("log entries and history events are redacted", () => {
    const entry = logEntry("warning", 0, { code: "gh-failed", message: "bad", stderr: "GH_TOKEN=abcdefgh1234\nfailed", argv: ["gh", "api"] });
    expect(entry).not.toContain("abcdefgh1234");
    expect(entry).toContain("gh api");
    expect(problemEvent("warning", "j", { code: "c", message: "x", stderr: "Bearer abcdefghijkl" }).stderr).toEqual(["Bearer [redacted]"]);
  });
});

describe("problem bookkeeping", () => {
  test("the first occurrence is new; repeats bump count and lastAt; clearing says how long it lasted", () => {
    const map = {};
    expect(raise(map, { code: "gh-failed", message: "a" }, 1000)).toMatchObject({ first: true, changed: false });
    expect(raise(map, { code: "gh-failed", message: "a" }, 2000)).toMatchObject({ first: false, changed: false });
    expect(raise(map, { code: "gh-failed", message: "b" }, 3000)).toMatchObject({ first: false, changed: true });
    expect(map["gh-failed"]).toMatchObject({ count: 3, since: 1000, lastAt: 3000, message: "b" });
    expect(clear(map, "gh-failed", 6000)).toMatchObject({ after: 5000, count: 3 });
    expect(clear(map, "gh-failed", 7000)).toBeNull();
  });

  test("problemsOf lists unresolved ones, and none for a finished job", () => {
    const entry = { problems: { b: { code: "b", message: "m", since: 2, count: 1 }, a: { code: "a", message: "n", since: 1, count: 4 } } };
    expect(problemsOf(entry).map((p) => p.code)).toEqual(["a", "b"]);
    expect(problemsOf(entry, true)).toEqual([]);
    expect(problemsOf(undefined)).toEqual([]);
  });

  test("tailLines keeps the last lines, cut short", () => {
    expect(tailLines("a\n\nb\nc\nd", 2)).toEqual(["c", "d"]);
    expect(tailLines("x".repeat(500))[0].length).toBe(300);
  });
});

describe("stoppedReason", () => {
  const base = { launched: { folder: "/w", at: 0 }, folderExists: true, agentStatus: "working", now: 200_000, startMs: 60_000 };
  test("a missing worktree stops a job", () => {
    expect(stoppedReason({ ...base, folderExists: false })).toMatchObject({ code: "worktree-missing", reason: "worktree missing" });
  });
  test("an agent that never worked and is gone stops it, after it had time to start", () => {
    expect(stoppedReason({ ...base, agentStatus: null })).toMatchObject({ code: "agent-exited" });
    expect(stoppedReason({ ...base, agentStatus: null, now: 30_000 })).toBeNull();
  });
  test("an agent that finished, has a PR, or is braked isn't a stopped job", () => {
    expect(stoppedReason({ ...base, agentStatus: null, launched: { ...base.launched, worked: true } })).toBeNull();
    expect(stoppedReason({ ...base, agentStatus: null, launched: { ...base.launched, pr: { number: 3 } } })).toBeNull();
    expect(stoppedReason({ ...base, agentStatus: null, launched: { ...base.launched, braked: {} } })).toBeNull();
    expect(stoppedReason({ ...base })).toBeNull();
  });
});

describe("a stopped job (worktree missing)", () => {
  const job = readJob("show-counts", JSON.stringify({ prompt: "Do it", repo: "~/r" })).job;
  const launched = { at: Date.now() - 3_600_000, hash: job.hash, branch: "queue/x", folder: join(home, "gone"), route: { agent: "claude", model: "sonnet", effort: "medium" } };

  test("moves to needs-you, is recorded once, and leaves a log", async () => {
    await store.ensureFolders();
    await store.updateState((s) => { s.jobs["show-counts"] = { createdAt: 1, approval: { route: launched.route }, launched }; });
    const why = stoppedReason({ launched, folderExists: false, agentStatus: undefined, now: Date.now(), startMs: 60_000 });
    expect(await store.markStopped("show-counts", launched, why)).toBeTruthy();
    expect(await store.markStopped("show-counts", launched, why)).toBe(false);

    const state = await store.loadState();
    const seen = events().filter((e) => e.job === "show-counts");
    expect(seen.map((e) => e.type)).toEqual(["stopped", "error"]);
    expect(seen[0]).toMatchObject({ version: 1, reason: "worktree missing", lastSeen: launched.at });
    expect(seen[1]).toMatchObject({ code: "worktree-missing", fatal: true, cwdExists: false });

    const log = readFileSync(store.logPath("show-counts"), "utf8");
    expect(log).toContain("STOPPED");
    expect(log).toContain("(missing)");

    // The job file's hash is the one the state holds: statusOf reads it as launched.
    const withState = { ...job, hash: launched.hash };
    expect(statusOf(withState, [withState], state)).toMatchObject({ phase: "needs-you", text: "Stopped: worktree missing" });
    const rows = summarize([withState], state);
    expect(rows.active[0].problems.map((p) => p.code)).toEqual(["worktree-missing"]);
    expect(summaryLines(rows).join("\n")).toContain("⚠ 1 unresolved warning");
  });
});

describe("warnings", () => {
  test("a repeating warning is logged once, counted in state, and recovered when it clears", async () => {
    await store.updateState((s) => { s.jobs.poll = { createdAt: 1 }; });
    const p = { code: "gh-failed", message: "gh pr view: its working folder /x doesn't exist", where: "github.js", cwd: "/x", stderr: "boom\nGH_TOKEN=abcdefgh1234" };
    for (let i = 0; i < 5; i++) await store.reportProblem("poll", p);
    let state = await store.loadState();
    expect(state.jobs.poll.problems["gh-failed"]).toMatchObject({ count: 5 });
    let mine = events().filter((e) => e.job === "poll");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: "warning", code: "gh-failed", cwd: "/x", cwdExists: false, count: 1, stderr: ["boom", "GH_TOKEN=[redacted]"] });
    const log = readFileSync(store.logPath("poll"), "utf8");
    expect(log.match(/WARNING/g)).toHaveLength(1);
    expect(log).not.toContain("abcdefgh1234");

    state = await store.resolveProblem("poll", "gh-failed");
    expect(state.jobs.poll.problems).toBeUndefined();
    mine = events().filter((e) => e.job === "poll");
    expect(mine.map((e) => e.type)).toEqual(["warning", "recovered"]);
    expect(mine[1]).toMatchObject({ code: "gh-failed", count: 5 });
    expect(typeof mine[1].after).toBe("number");
    // Nothing to recover from the second time.
    await store.resolveProblem("poll", "gh-failed");
    expect(events().filter((e) => e.job === "poll")).toHaveLength(2);
  });

  test("a new message for the same code is logged in the detail log, not history", async () => {
    await store.updateState((s) => { s.jobs.msg = { createdAt: 1 }; });
    await store.reportProblem("msg", { code: "c", message: "one" });
    await store.reportProblem("msg", { code: "c", message: "two" });
    expect(events().filter((e) => e.job === "msg")).toHaveLength(1);
    expect(readFileSync(store.logPath("msg"), "utf8").match(/WARNING/g)).toHaveLength(2);
  });

  test("an environment secret in a message stays out of the log when the problem recovers", async () => {
    process.env.UQ_TEST_SECRET = "plainsecret77";
    await store.updateState((s) => { s.jobs.envj = { createdAt: 1 }; });
    await store.reportProblem("envj", { code: "c", message: "failed with plainsecret77" });
    await store.resolveProblem("envj", "c");
    delete process.env.UQ_TEST_SECRET;
    const log = readFileSync(store.logPath("envj"), "utf8");
    expect(log).toContain("RECOVERED");
    expect(log).not.toContain("plainsecret77");
    expect(JSON.stringify(events().filter((e) => e.job === "envj"))).not.toContain("plainsecret77");
    expect(JSON.stringify((await store.loadState()).jobs.envj)).not.toContain("plainsecret77");
  });

  test("a queue-wide problem has no job or log", async () => {
    await store.reportProblem(null, { code: "allowance-unreadable", message: "stale" });
    expect((await store.loadState()).problems["allowance-unreadable"].count).toBe(1);
    expect(events().find((e) => e.code === "allowance-unreadable")).toMatchObject({ type: "warning", job: null });
  });
});

describe("log retention", () => {
  const now = 100 * LOG_KEEP_MS;
  const none = () => null;
  test("a log goes 7 days after its job finished, and not before", () => {
    const files = [{ id: "a", mtime: now }, { id: "b", mtime: now }];
    const finishedAt = (id) => (id === "a" ? now - LOG_KEEP_MS - 1 : now - LOG_KEEP_MS + 1000);
    expect(expiredLogs(files, { finishedAt, hasJob: () => true, now })).toEqual(["a"]);
  });
  test("a running job keeps its log; a deleted or unknown job's goes after a week", () => {
    const files = [{ id: "run", mtime: 0 }, { id: "del", mtime: now }, { id: "orphan", mtime: 0 }, { id: "newer", mtime: now }];
    const out = expiredLogs(files, { finishedAt: none, deletedAt: { del: 0 }, hasJob: (id) => id === "run", now });
    expect(out.sort()).toEqual(["del", "orphan"]);
  });
  test("pruneLogs deletes the files", async () => {
    const dir = join(home, "usage-queue", "logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "old-orphan.log"), "x");
    writeFileSync(join(dir, "fresh-orphan.log"), "x");
    const old = new Date(Date.now() - 8 * 24 * 3_600_000);
    utimesSync(join(dir, "old-orphan.log"), old, old);
    expect(await store.pruneLogs({ jobs: {} })).toEqual(["old-orphan"]);
    expect(existsSync(join(dir, "old-orphan.log"))).toBe(false);
    expect(existsSync(join(dir, "fresh-orphan.log"))).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });
});
