import { describe, expect, mock, test } from "bun:test";

// store.js reads and writes through the host; back it with a map for storage tests.
const files = new Map();
mock.module("herdr", () => ({
  appHome: () => "/app",
  home: () => "/home",
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  setShared: () => {},
  shared: () => undefined,
  readTextFile: async (path) => files.get(path) ?? null,
  writeTextFile: async (path, text, expected) => {
    if ((files.get(path) ?? null) !== expected) throw new Error("changed");
    files.set(path, text);
  },
}));
const { hashText, loadState, rewriteJob, setJobArchive } = await import("../herdr-app/mods/usage-queue/store.js");
const { blockedBy } = await import("../herdr-app/mods/usage-queue/queue.js");

const original = JSON.stringify({ about: "T", prompt: "old", where: { worktree: { repo: "~/r" } }, priority: 2 }, null, 2) + "\n";

describe("rewriteJob", () => {
  test("changes the prompt and keeps the other fields", async () => {
    files.set("/j.json", original);
    const hash = await rewriteJob({ file: "/j.json", hash: hashText(original) }, (raw) => { raw.prompt = "new"; });
    const raw = JSON.parse(files.get("/j.json"));
    expect(raw).toEqual({ about: "T", prompt: "new", where: { worktree: { repo: "~/r" } }, priority: 2 });
    expect(hash).toBe(hashText(files.get("/j.json")));
  });

  test("refuses when the file changed since the job was read", async () => {
    files.set("/j.json", original);
    await expect(rewriteJob({ file: "/j.json", hash: "stale" }, (raw) => { raw.prompt = "new"; })).rejects.toThrow(/changed/);
    expect(files.get("/j.json")).toBe(original);
  });

  test("refuses when the file is gone", async () => {
    files.delete("/j.json");
    await expect(rewriteJob({ file: "/j.json", hash: "x" }, () => {})).rejects.toThrow(/gone/);
  });
});

describe("setJobArchive", () => {
  const statePath = "/app/usage-queue/state.json";
  const job = (id, overrides = {}) => ({ id, hash: "same-file", at: 1, ...overrides });
  const entry = (launched) => ({
    approval: { hash: "same-file", route: { agent: "codex" } },
    launched: { hash: "same-file", at: 1, ...launched },
  });
  const seed = (jobs) => files.set(statePath, JSON.stringify({ version: 1, jobs }));

  test("archives one job, then archives the rest in bulk and undoes just that selection", async () => {
    const merged = entry({ pr: { mode: "review", phase: "merged", number: 42, url: "https://example.com/pr/42" } });
    const agentDone = entry({ finishedAt: 2 });
    const markedDone = entry({ markedFinishedAt: 3 });
    const working = entry({});
    const jobs = { merged, agentDone, markedDone, working };
    seed(jobs);

    const single = await setJobArchive([job("merged")], true);
    expect(single.changed.map(({ id }) => id)).toEqual(["merged"]);
    expect((await loadState()).jobs.merged.launched.archivedAt).toBe(single.changed[0].archivedAt);

    const bulk = await setJobArchive([job("merged"), job("agentDone"), job("markedDone"), job("working")], true);
    expect(bulk.changed.map(({ id }) => id)).toEqual(["agentDone", "markedDone"]);
    expect(bulk.state.jobs.merged.launched).toEqual({ ...merged.launched, archivedAt: single.changed[0].archivedAt });
    expect(bulk.state.jobs.working).toEqual(working);
    expect(blockedBy({ id: "follow-up", after: "merged" }, [job("merged")], bulk.state)).toBeNull();

    const undo = await setJobArchive(bulk.changed, false);
    expect(undo.changed.map(({ id }) => id)).toEqual(["agentDone", "markedDone"]);
    expect(undo.state.jobs).toEqual({ ...jobs, merged: bulk.state.jobs.merged });
    expect((await setJobArchive(single.changed, false)).state.jobs).toEqual(jobs);
  });

  test("a stale action cannot archive a new run or restore a later archive", async () => {
    const newerRun = entry({ at: 5, finishedAt: 6 });
    const newerArchive = entry({ finishedAt: 7, archivedAt: 9 });
    seed({ newerRun, newerArchive });
    expect((await setJobArchive([job("newerRun")], true)).changed).toEqual([]);
    expect((await setJobArchive([job("newerArchive", { archivedAt: 8 })], false)).changed).toEqual([]);
    expect((await loadState()).jobs).toEqual({ newerRun, newerArchive });
  });
});
