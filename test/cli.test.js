import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addedText, checkJob, jobFromOptions, listOrder, repoNameOf, run, statusOf, timeOf } from "../herdr-app/mods/usage-queue/cli.js";
import { readJob } from "../herdr-app/mods/usage-queue/queue.js";

const job = (id, extra = {}) => readJob(id, JSON.stringify({ prompt: "Do it", repo: "~/r", ...extra })).job;
const text = (extra = {}) => JSON.stringify({ prompt: "Do it", repo: "~/r", ...extra });
const route = { agent: "claude", model: "sonnet", effort: "medium" };

describe("checkJob", () => {
  test("a plain job is fine", () => {
    expect(checkJob("a", text())).toMatchObject({ errors: [], warnings: [] });
  });

  test("a file the mod can't read is an error", () => {
    expect(checkJob("a", "{").errors[0]).toContain("Not valid JSON");
    expect(checkJob("a", JSON.stringify({ repo: "~/r" })).errors).toEqual(["No prompt."]);
  });

  test("fields that aren't built, or aren't fields, are warned about", () => {
    const { errors, warnings } = checkJob("a", text({ repeat: "weekly", maxMinutes: 4, colour: "red", where: { background: { cwd: "/x" } } }));
    expect(errors).toEqual([]);
    expect(warnings.join("\n")).toContain(`"repeat" isn't built yet`);
    expect(warnings.join("\n")).toContain(`"maxMinutes" isn't built yet`);
    expect(warnings.join("\n")).toContain(`"colour" isn't a job field`);
    expect(warnings.join("\n")).toContain("background");
  });

  test("unknown agents, models and efforts are errors; pinned pools aren't built", () => {
    expect(checkJob("a", text({ agents: ["clod"] })).errors[0]).toContain(`Unknown agent "clod"`);
    expect(checkJob("a", text({ agents: ["claude:work"] })).errors[0]).toContain("isn't built yet");
    expect(checkJob("a", text({ model: { claude: "opux" }, effort: { claude: "medium" } })).errors[0]).toContain(`no model "opux"`);
    expect(checkJob("a", text({ model: { claude: "opus" }, effort: { claude: "huge" } })).errors[0]).toContain(`no effort "huge"`);
    expect(checkJob("a", text({ model: { claude: "opus" } })).warnings[0]).toContain(`no "effort"`);
  });

  test("an agent that can't run the permission profile", () => {
    const catalog = { agents: [{ id: "x", name: "X", models: [], efforts: [] }] };
    expect(checkJob("a", text({ agents: ["x"], permissions: "plan" }), { catalog }).errors[0]).toContain("can't run the Plan profile");
  });

  test("after: a missing job is an error, a deleted one a warning, a loop an error", () => {
    const jobs = [job("b", { after: "a" }), job("c")];
    expect(checkJob("a", text({ after: "nope" }), { jobs }).errors[0]).toContain("no job named nope");
    expect(checkJob("a", text({ after: "gone" }), { jobs, state: { jobs: {}, deleted: { gone: 1 } } }).warnings[0]).toContain("was deleted");
    expect(checkJob("a", text({ after: "b" }), { jobs }).errors[0]).toContain("a loop");
    expect(checkJob("a", text({ after: "c" }), { jobs }).errors).toEqual([]);
  });

  test("a repo that isn't there", () => {
    expect(checkJob("a", text(), { repoExists: () => false }).errors[0]).toContain("isn't a git checkout");
  });
});

describe("statusOf", () => {
  const a = { ...job("a"), hash: "ha", createdAt: 1 };
  const b = { ...job("b", { after: "a" }), hash: "hb", createdAt: 2 };
  const jobs = [a, b];

  test("before launch: needs allocation, waiting, saved, auto", () => {
    expect(statusOf(a, jobs, { jobs: {} }).phase).toBe("needs-allocation");
    expect(statusOf(b, jobs, { jobs: {} })).toMatchObject({ phase: "waiting", text: "Waits for a, which isn't launched yet" });
    expect(statusOf(a, jobs, { jobs: { a: { approval: { hash: "ha", route } } } }).phase).toBe("saved");
    expect(statusOf(a, jobs, { jobs: { a: { approval: { hash: "ha", route, auto: true } } } }).phase).toBe("auto");
  });

  test("after launch: working, braked, PR, needs you, done", () => {
    const launched = (l) => ({ jobs: { a: { approval: { hash: "ha", route }, launched: { hash: "ha", at: 1, ...l } } } });
    expect(statusOf(a, jobs, launched({})).phase).toBe("working");
    expect(statusOf(a, jobs, launched({ braked: { reason: "stale reading" } })).text).toBe("Braked: stale reading");
    expect(statusOf(a, jobs, launched({ pr: { mode: "review", phase: "in-review", number: 4, rounds: 1 } })).text).toBe("PR r#4 · review round 1");
    expect(statusOf(a, jobs, launched({ pr: { mode: "review", phase: "needs-you", number: 4 } })).phase).toBe("needs-you");
    expect(statusOf(a, jobs, launched({ pr: { mode: "merge", phase: "merged", number: 4 } })).text).toBe("Merged r#4");
    expect(statusOf(a, jobs, launched({ finishedAt: 2 })).phase).toBe("done");
    expect(statusOf(a, jobs, launched({ pr: { mode: "merge", phase: "working", number: null, goneNoted: true } })).phase)
      .toBe("needs-you");
  });

  test("PR numbers name their repo", () => {
    const launched = (pr) => ({ jobs: { a: { approval: { hash: "ha", route }, launched: { hash: "ha", at: 1, pr } } } });
    const game = { ...a, repo: "~/Code/london-game/" };
    expect(statusOf(game, jobs, launched({ mode: "merge", phase: "merged", number: 36 })).text).toBe("Merged london-game#36");
    expect(statusOf(game, jobs, launched({ mode: "review", phase: "in-review", number: 12, rounds: 2 })).text)
      .toBe("PR london-game#12 · review round 2");
    expect(statusOf(game, jobs, launched({ mode: "review", phase: "approved", number: 12 })).text).toBe("PR london-game#12 approved: merge it");
    expect(statusOf(game, jobs, launched({ mode: "review", phase: "closed", number: 12 })).text).toBe("PR london-game#12 closed");
    expect(statusOf(game, jobs, launched({ mode: "review", phase: "needs-you", number: 12 })).text).toBe("PR london-game#12 needs you");
    // The url's repo wins over the checkout's folder name.
    const viaUrl = launched({ mode: "merge", phase: "merged", number: 7, url: "https://github.com/me/herdr-usage-queue/pull/7" });
    expect(statusOf({ ...a, repo: "~/Code/uq" }, jobs, viaUrl).text).toBe("Merged herdr-usage-queue#7");
  });

  test("repoNameOf", () => {
    expect(repoNameOf({ repo: "~/Code/london-game" })).toBe("london-game");
    expect(repoNameOf({ repo: "/x/y/" })).toBe("y");
    expect(repoNameOf({ repo: "~/x" }, { url: "https://github.com/o/real/pull/3" })).toBe("real");
    expect(repoNameOf({ repo: "~/x" }, { url: null })).toBe("x");
  });

  test("an edited job is back in the queue", () => {
    const state = { jobs: { a: { approval: { hash: "old", route }, launched: { hash: "old", at: 1 } } } };
    expect(statusOf(a, jobs, state).phase).toBe("needs-allocation");
  });
});

test("add's options become a job file the mod reads back the same", () => {
  const raw = jobFromOptions({ title: "Fix", agents: "claude, codex", model: ["claude=opus"], effort: ["claude=high"],
    priority: "2", pr: "review", permissions: "edit", after: "x", auto: true }, " Fix it \n", "~/r");
  const { job } = readJob("j", JSON.stringify(raw));
  expect(job).toMatchObject({ title: "Fix", prompt: "Fix it", repo: "~/r", agents: ["claude", "codex"], priority: 2,
    launch: "auto", pr: "review", permissions: "edit", after: "x", model: { claude: "opus" }, effort: { claude: "high" } });
});

describe("timeOf and listOrder", () => {
  const H = 3_600_000, M = 60_000, NOW = 100 * 24 * H;
  const a = { ...job("a"), hash: "ha", createdAt: NOW - 3 * H };
  const launched = (l) => ({ jobs: { a: { approval: { hash: "ha", route }, launched: { hash: "ha", at: NOW - 14 * M, ...l } } } });

  test("queued, launched, finished, merged", () => {
    expect(timeOf(a, { jobs: {} }, NOW)).toEqual({ at: NOW - 3 * H, atKind: "queued", when: "queued 3h ago" });
    expect(timeOf({ ...a, createdAt: 0 }, { jobs: {} }, NOW)).toEqual({ at: null, atKind: "queued", when: "queued" });
    expect(timeOf(a, launched({}), NOW, "working")).toEqual({ at: NOW - 14 * M, atKind: "launched", when: "working for 14m" });
    expect(timeOf(a, launched({ braked: { reason: "x" } }), NOW, "braked").when).toBe("launched 14m ago");
    expect(timeOf(a, launched({ finishedAt: NOW - 27 * H }), NOW, "done"))
      .toEqual({ at: NOW - 27 * H, atKind: "finished", when: "finished 1d 3h ago" });
    expect(timeOf(a, launched({ pr: { mode: "merge", phase: "merged", number: 4, changedAt: NOW - 2 * H } }), NOW, "done"))
      .toEqual({ at: NOW - 2 * H, atKind: "finished", when: "merged 2h ago" });
    expect(timeOf(a, launched({ markedFinishedAt: NOW - H, pr: { mode: "merge", phase: "in-review", number: 4 } }), NOW, "done").when)
      .toBe("finished 1h ago");
  });

  test("a finished job with no recorded time falls back to its launch", () => {
    expect(timeOf(a, launched({ pr: { mode: "merge", phase: "merged", number: 4 } }), NOW, "done"))
      .toMatchObject({ at: NOW - 14 * M, atKind: "launched", when: "launched 14m ago" });
  });

  test("an edited job's old launch doesn't count", () => {
    const state = { jobs: { a: { approval: { hash: "old", route }, launched: { hash: "old", at: NOW - H, finishedAt: NOW - M } } } };
    expect(timeOf(a, state, NOW).atKind).toBe("queued");
  });

  test("unfinished by priority first, then finished newest first", () => {
    const rows = [
      { id: "old-done", phase: "done", priority: 1, at: NOW - 7 * 24 * H },
      { id: "low", phase: "working", priority: 5, at: NOW - H },
      { id: "new-done", phase: "done", priority: 5, at: NOW - H },
      { id: "high", phase: "needs-allocation", priority: 1, at: NOW - 9 * H },
      { id: "unknown-done", phase: "done", priority: 1, at: null },
      { id: "b-mid", phase: "auto", priority: 3, at: NOW },
      { id: "a-mid", phase: "pr", priority: 3, at: NOW },
    ];
    expect(rows.sort(listOrder).map((r) => r.id)).toEqual(["high", "a-mid", "b-mid", "low", "new-done", "old-done", "unknown-done"]);
  });
});

describe("the commands, end to end", () => {
  let dir, base, repo, worktree;
  const git = (cwd, ...args) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const NOW = Date.UTC(2026, 10, 30, 12);
  const cli = (...argv) => {
    const lines = [];
    const code = run(argv, { base, out: (l) => lines.push(l), now: NOW });
    return { code, out: lines.join("\n") };
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "uq-cli-"));
    base = join(dir, "usage-queue");
    repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "start");
    worktree = join(dir, "wt");
    git(repo, "worktree", "add", "-q", "-b", "side", worktree);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("add writes a job file for the main checkout, even from a worktree", () => {
    const r = cli("add", "--prompt", "Write the docs", "--title", "Docs", "--repo", worktree, "--id", "docs", "--json");
    expect(r.code).toBe(0);
    const result = JSON.parse(r.out);
    expect(result).toMatchObject({ id: "docs", written: true, errors: [] });
    const file = JSON.parse(readFileSync(join(base, "jobs", "docs.json"), "utf8"));
    expect(file.where.worktree.repo).toBe(Bun.spawnSync(["realpath", repo]).stdout.toString().trim().replace(process.env.HOME, "~"));
    expect(readdirSync(join(base, "jobs"))).toEqual(["docs.json"]); // no temp file left behind
  });

  test("add refuses a bad after, a taken id, and writes nothing", () => {
    expect(cli("add", "--prompt", "x", "--repo", repo, "--after", "nope").code).toBe(1);
    expect(cli("add", "--prompt", "x", "--repo", repo, "--id", "docs").out).toContain("already a job named docs");
    expect(readdirSync(join(base, "jobs"))).toEqual(["docs.json"]);
  });

  test("a chain: add with --after, then list and status", () => {
    expect(cli("add", "--prompt", "Then publish", "--repo", repo, "--id", "publish", "--after", "docs").code).toBe(0);
    const { jobs } = JSON.parse(cli("list", "--json").out);
    expect(jobs.map((j) => [j.id, j.phase])).toEqual([["docs", "needs-allocation"], ["publish", "waiting"]]);
    expect(jobs.map((j) => j.repoName)).toEqual(["repo", "repo"]);
    expect(jobs[0].repo).toEndWith("/repo");
    const status = JSON.parse(cli("status", "publish", "--json").out);
    expect(status).toMatchObject({ id: "publish", repoName: "repo", after: "docs", phase: "waiting", allocation: null, launched: null });
  });

  test("list's repoName ignores an edited job's old launch", () => {
    const state = { jobs: { docs: { approval: { hash: "old", route: {} },
      launched: { hash: "old", at: 1, pr: { mode: "merge", phase: "merged", number: 3, url: "https://github.com/o/old-repo/pull/3" } } } } };
    writeFileSync(join(base, "state.json"), JSON.stringify(state));
    try {
      const docs = JSON.parse(cli("list", "--json").out).jobs.find((j) => j.id === "docs");
      expect(docs.repoName).toBe("repo");
      expect(JSON.parse(cli("status", "docs", "--json").out).repoName).toBe("repo");
    } finally { rmSync(join(base, "state.json"), { force: true }); }
  });

  test("list shows a time on every job: unfinished first, finished newest first; status shows times too", () => {
    const H = 3_600_000;
    const launched = (id, l) => {
      const hash = new Bun.CryptoHasher("sha256").update(readFileSync(join(base, "jobs", `${id}.json`), "utf8")).digest("hex").slice(0, 16);
      return { createdAt: NOW - 50 * H, approval: { hash, route }, launched: { hash, at: NOW - 4 * H, branch: "b", folder: "/f", ...l } };
    };
    cli("add", "--prompt", "Old", "--repo", repo, "--id", "t-old", "--priority", "1");
    cli("add", "--prompt", "New", "--repo", repo, "--id", "t-new", "--priority", "5");
    cli("add", "--prompt", "Run", "--repo", repo, "--id", "t-run", "--priority", "4");
    const state = { jobs: {
      docs: { createdAt: NOW - 3 * H }, publish: { createdAt: NOW - 2 * H },
      "t-old": launched("t-old", { finishedAt: NOW - 7 * 24 * H }),
      "t-new": launched("t-new", { pr: { mode: "merge", phase: "merged", number: 9, changedAt: NOW - 2 * H } }),
      "t-run": launched("t-run", {}),
    } };
    writeFileSync(join(base, "state.json"), JSON.stringify(state));
    try {
      const { jobs } = JSON.parse(cli("list", "--json").out);
      const ids = jobs.map((j) => j.id);
      expect(ids.slice(-2)).toEqual(["t-new", "t-old"]);
      expect(ids.indexOf("t-run")).toBeLessThan(ids.indexOf("t-new"));
      expect(jobs.every((j) => typeof j.at === "number" && j.when)).toBe(true);
      const byId = Object.fromEntries(jobs.map((j) => [j.id, j]));
      expect(byId.docs).toMatchObject({ at: NOW - 3 * H, atKind: "queued", when: "queued 3h ago" });
      expect(byId["t-run"]).toMatchObject({ at: NOW - 4 * H, atKind: "launched", when: "working for 4h" });
      expect(byId["t-new"]).toMatchObject({ at: NOW - 2 * H, atKind: "finished", when: "merged 2h ago" });
      expect(byId["t-old"]).toMatchObject({ atKind: "finished", when: "finished 7d ago" });

      const text = cli("list").out;
      expect(text).toContain("Merged repo#9 · merged 2h ago");
      expect(text).toContain("Working · working for 4h");
      expect(text.indexOf("t-new")).toBeLessThan(text.indexOf("t-old"));

      expect(JSON.parse(cli("status", "t-new", "--json").out)).toMatchObject({ at: NOW - 2 * H, atKind: "finished" });
      const st = cli("status", "t-new").out;
      expect(st).toContain("launched 4h ago (");
      expect(st).toContain("merged 2h ago (");
      expect(cli("status", "docs").out).toContain("queued 3h ago (");
    } finally {
      rmSync(join(base, "state.json"), { force: true });
      for (const id of ["t-old", "t-new", "t-run"]) rmSync(join(base, "jobs", `${id}.json`), { force: true });
    }
  });

  test("--dry-run checks without writing", () => {
    const r = cli("add", "--prompt", "Try", "--repo", repo, "--id", "try", "--dry-run");
    expect(r.code).toBe(0);
    expect(r.out).toContain('"prompt": "Try"');
    expect(existsSync(join(base, "jobs", "try.json"))).toBe(false);
  });

  test("validate reports each file, and fails on errors", () => {
    expect(cli("validate").code).toBe(0);
    writeFileSync(join(base, "jobs", "bad.json"), JSON.stringify({ prompt: "x", repo, after: "missing", deadline: "2027-01-01" }));
    const r = cli("validate", "--json");
    expect(r.code).toBe(1);
    const bad = JSON.parse(r.out).results.find((x) => x.id === "bad");
    expect(bad.errors[0]).toContain("no job named missing");
    expect(bad.warnings[0]).toContain(`"deadline" isn't built yet`);
    expect(cli("validate", "docs").code).toBe(0);
  });

  test("--allocate writes the field, and needs a pinned model and effort", () => {
    const bad = cli("add", "--prompt", "x", "--repo", repo, "--allocate", "--model", "claude=sonnet", "--dry-run");
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("--allocate needs --model and --effort");

    const off = JSON.parse(cli("add", "--prompt", "Alloc", "--repo", repo, "--id", "alloc-off", "--model", "claude=sonnet",
      "--effort", "claude=medium", "--auto", "--allocate", "--json").out);
    expect(off).toMatchObject({ written: true, allocated: false, job: { allocate: true, launch: "auto" } });
    expect(JSON.parse(readFileSync(join(base, "jobs", "alloc-off.json"), "utf8")).allocate).toBe(true);
    expect(cli("validate", "alloc-off").code).toBe(0);

    writeFileSync(join(base, "state.json"), JSON.stringify({ agentAllocate: true, jobs: {} }));
    const on = cli("add", "--prompt", "Alloc", "--repo", repo, "--id", "alloc-on", "--model", "claude=sonnet",
      "--effort", "claude=medium", "--auto", "--allocate");
    expect(on.code).toBe(0);
    expect(on.out).toContain("shows as Auto");
    rmSync(join(base, "state.json"));
  });

  test("the add message says whether the job gets allocated", () => {
    expect(addedText({ allocate: true, launch: "auto" }, { agentAllocate: true })).toContain("shows as Auto");
    expect(addedText({ allocate: true, launch: "approve" }, { agentAllocate: true })).toContain("shows as Saved");
    const off = addedText({ allocate: true, launch: "auto" }, {});
    expect(off).toContain("Needs allocation");
    expect(off).toContain("Let agents allocate jobs");
    expect(addedText({ launch: "approve" }, { agentAllocate: true })).not.toContain("allocate");
  });

  test("status of a job that isn't there, and usage errors", () => {
    expect(cli("status", "nope").code).toBe(1);
    expect(cli("add", "--repo", repo).code).toBe(2);
    expect(cli("frobnicate").code).toBe(2);
    expect(cli("--help").code).toBe(0);
  });
});
