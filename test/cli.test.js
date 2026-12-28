import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addedText, allowanceLines, allowanceOf, checkJob, jobFromOptions, listOrder, readCachedReport, repoNameOf, routeOf, routeText, run, shorten, statusOf, summarize, summaryLines, timeOf } from "../herdr-app/mods/usage-queue/cli.js";
import { mergeCatalog } from "../herdr-app/mods/usage-queue/catalog.js";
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

describe("routeOf and routeText", () => {
  const a = { ...job("a"), hash: "ha", createdAt: 1 };

  test("returns null before allocation or when the job was edited", () => {
    expect(routeOf(a, { jobs: {} })).toBeNull();
    expect(routeOf(a, { jobs: { a: { approval: { hash: "old", route } } } })).toBeNull();
    expect(routeOf(a, { jobs: { a: { approval: { hash: "ha", route: {} } } } })).toBeNull();
  });

  test("returns the allocated route, preferring the launched route when set", () => {
    expect(routeOf(a, { jobs: { a: { approval: { hash: "ha", route } } } }))
      .toEqual({ agent: "claude", model: "sonnet", effort: "medium" });
    const launchedRoute = { agent: "codex", model: "gpt-6.2-astra", effort: "xhigh" };
    expect(routeOf(a, { jobs: { a: { approval: { hash: "ha", route }, launched: { hash: "ha", at: 1, route: launchedRoute } } } }))
      .toEqual(launchedRoute);
    // Falls back to approval.route if launched has no route field.
    expect(routeOf(a, { jobs: { a: { approval: { hash: "ha", route }, launched: { hash: "ha", at: 1 } } } }))
      .toEqual({ agent: "claude", model: "sonnet", effort: "medium" });
  });

  test("formats agent, model label and effort from the catalog, falling back to raw ids", () => {
    expect(routeText(null)).toBeNull();
    expect(routeText({ agent: null, model: null, effort: null })).toBeNull();
    expect(routeText({ agent: "claude", model: "sonnet", effort: "medium" })).toBe("Claude · Sonnet · medium");
    expect(routeText({ agent: "codex", model: "gpt-6.2-astra", effort: "high" })).toBe("Codex · GPT-6.2 Astra · high");
    expect(routeText({ agent: "agy", model: "gemini-4-neon", effort: "high" })).toBe("Antigravity · Gemini Neon · high");
    expect(routeText({ agent: "claude", model: "opus-9", effort: "max" })).toBe("Claude · opus-9 · max");
    expect(routeText({ agent: "custom", model: "m1", effort: "low" })).toBe("custom · m1 · low");
    const custom = mergeCatalog({ agents: [{ id: "codex", models: [{ id: "gpt-5.4", label: "GPT-5.4", tier: "big" }] }] });
    expect(routeText({ agent: "codex", model: "gpt-5.4", effort: "xhigh" }, custom)).toBe("Codex · GPT-5.4 · xhigh");
  });
});

test("add's options become a job file the mod reads back the same", () => {
  const raw = jobFromOptions({ title: "Fix", agents: "claude, codex", model: ["claude=opus"], effort: ["claude=high"],
    priority: "2", pr: "review", permissions: "edit", after: "x", auto: true }, " Fix it \n", "~/r");
  const { job } = readJob("j", JSON.stringify(raw));
  expect(job).toMatchObject({ title: "Fix", prompt: "Fix it", repo: "~/r", agents: ["claude", "codex"], priority: 2,
    launch: "auto", pr: "review", permissions: "edit", after: "x", model: { claude: "opus" }, effort: { claude: "high" } });
});

test("add with --agents all selects all catalog agents", () => {
  const defaultRaw = jobFromOptions({ agents: "all" }, "Fix it", "~/r");
  expect(defaultRaw.agents).toEqual(["claude", "codex", "agy"]);

  const customCatalog = { agents: [{ id: "claude" }, { id: "pi" }] };
  const customRaw = jobFromOptions({ agents: "all" }, "Fix it", "~/r", customCatalog);
  expect(customRaw.agents).toEqual(["claude", "pi"]);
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

describe("summarize and summaryLines", () => {
  const H = 3_600_000, NOW = Date.UTC(2026, 10, 30, 12);
  const mk = (id, title, extra = {}) => ({ ...job(id, { about: title, ...extra }), hash: `h-${id}`, createdAt: NOW - 30 * H });
  const ok = (id, l = {}, extra = {}) => ({ approval: { hash: `h-${id}`, route, ...extra }, launched: { hash: `h-${id}`, at: NOW - 3 * H, ...l } });
  const merged = (id, n, hoursAgo) => ok(id, { pr: { mode: "merge", phase: "merged", number: n, url: `https://github.com/o/game/pull/${n}`, changedAt: NOW - hoursAgo * H } });
  const jobs = [
    mk("alloc", "Needs sizing"), mk("auto", "On auto"), mk("saved", "Saved one"), mk("wait", "Waiter", { after: "alloc" }),
    mk("pr", "In review"), mk("work", "Busy"), mk("brake", "Braked one"), mk("you", "Look at me"), mk("gone", "Gone agent"),
    mk("d1", "Done 1"), mk("d2", "Done 2"), mk("d3", "Done 3"), mk("d4", "Done 4"), mk("old", "Old done"),
  ];
  const state = { jobs: {
    auto: { approval: { hash: "h-auto", route, auto: true } }, saved: { approval: { hash: "h-saved", route } },
    pr: ok("pr", { pr: { mode: "review", phase: "in-review", number: 5 } }), work: ok("work"),
    brake: ok("brake", { braked: { reason: "allowance at the reserve" } }),
    you: ok("you", { pr: { mode: "review", phase: "needs-you", number: 6, url: "https://github.com/o/game/pull/6" } }),
    gone: ok("gone", { folder: "/tmp/wt", pr: { mode: "review", phase: "working", number: null, goneNoted: true } }),
    d1: merged("d1", 1, 1), d2: merged("d2", 2, 5), d3: ok("d3", { finishedAt: NOW - 10 * H }), d4: merged("d4", 4, 23), old: merged("old", 9, 25),
  } };
  const s = summarize(jobs, state, NOW);

  test("counts by phase leave out zeros; done counts only the last 24 hours", () => {
    expect(s.counts).toEqual({ "needs-you": 2, braked: 1, working: 1, pr: 1, waiting: 1, auto: 1, saved: 1, "needs-allocation": 1, done: 4 });
    expect(s.hiddenDone).toBe(1);
    expect(summaryLines(s, NOW)[0]).toBe("2 needs you · 1 braked · 1 working · 1 in PR · 1 waiting · 1 on Auto · 1 saved · 1 to allocate · 4 done today");
  });

  test("active jobs, most urgent first; needs-you says what to do", () => {
    expect(s.active.map((r) => r.id)).toEqual(["gone", "you", "brake", "work", "pr", "wait", "auto", "saved", "alloc"]);
    expect(s.active[0]).toMatchObject({ next: "Look in its space (/tmp/wt)", prUrl: null });
    expect(s.active[1]).toMatchObject({ next: "Review the PR", prUrl: "https://github.com/o/game/pull/6" });
    const lines = summaryLines(s, NOW);
    expect(lines).toContain("  → Review the PR https://github.com/o/game/pull/6");
    expect(lines).toContain("- Busy: Working · working for 3h");
  });

  test("recent done: newest first, at most 3 named, cut off at 24 hours", () => {
    expect(s.doneRecently.map((r) => r.id)).toEqual(["d1", "d2", "d3", "d4"]);
    const lines = summaryLines(s, NOW);
    expect(lines.at(-2)).toBe("Done today: Done 1 (game#1, 1h ago), Done 2 (game#2, 5h ago), Done 3 (10h ago), and 1 more");
    expect(lines.at(-1)).toBe("1 done earlier: list --all shows everything");
    // Two hours later, d4 is past the cutoff too.
    const later = summarize(jobs, state, NOW + 2 * H);
    expect(later.doneRecently.map((r) => r.id)).toEqual(["d1", "d2", "d3"]);
    expect(later.hiddenDone).toBe(2);
  });

  test("nothing queued or running", () => {
    const done = [mk("d1", "Done 1")];
    expect(summaryLines(summarize(done, { jobs: { d1: merged("d1", 1, 1) } }, NOW), NOW)[0]).toBe("Nothing queued or running · 1 done today");
    expect(summaryLines(summarize([], { jobs: {} }, NOW), NOW)).toEqual(["Nothing queued or running"]);
  });

  test("long titles are shortened", () => {
    expect(shorten("x".repeat(80))).toHaveLength(50);
    expect(shorten("short")).toBe("short");
  });
});

describe("allowance", () => {
  const H = 3_600_000, NOW = Date.UTC(2026, 10, 30, 12);
  const at = (ms) => new Date(NOW + ms).toISOString();
  const catalog = mergeCatalog(null);
  const REPORT = {
    claude: { windows: [
      { label: "5h session", used_percent: 38, resets_at: at(2 * H) },
      { label: "7d weekly", used_percent: 0, resets_at: at(5 * 24 * H) },
    ] },
    codex: { windows: [{ label: "Weekly", used_percent: 88, resets_at: at(53 * H) }] },
    read_at: { claude: NOW - 60_000, codex: NOW - 60_000 },
    ttl: { claude: 180_000, codex: 3_600_000 },
  };

  test("one line per agent: the sidebar's light, the window nearest its reserve, and the brake", () => {
    const a = allowanceOf(REPORT, catalog, { jobs: {} }, NOW);
    expect(a.allowanceError).toBeNull();
    expect(a.allowance.map((x) => x.agent)).toEqual(["claude", "codex"]);
    expect(a.allowance[0]).toMatchObject({ agent: "claude", light: "green", left: 62, window: "5h session", resetsAt: NOW + 2 * H, reserve: 25, stale: false });
    expect(allowanceLines(a, false, NOW)).toEqual([
      "Claude: green (Ready) · 62% left of 5h session, resets in 2h · brake at 25%",
      "Codex: red (Not yet) · 12% left of Weekly, resets in 2d 5h · brake at 15%",
    ]);
  });

  test("uses the reserve saved in Settings, and says when auto launches are paused", () => {
    const a = allowanceOf(REPORT, catalog, { jobs: {}, reserve: { "5h": 10, weekly: 5 } }, NOW);
    const lines = allowanceLines(a, true, NOW);
    expect(lines[1]).toBe("Codex: yellow (Open) · 12% left of Weekly, resets in 2d 5h · brake at 5%");
    expect(lines.at(-1)).toBe("Auto launches are paused");
  });

  test("uses the saved minimum headroom for the status light", () => {
    const report = { ...REPORT, codex: { windows: [{ label: "Weekly", used_percent: 91, resets_at: at(53 * H) }] } };
    const state = { jobs: {}, reserve: { weekly: 5 } };
    expect(allowanceOf(report, catalog, state, NOW).allowance[1].light).toBe("red");
    expect(allowanceOf(report, catalog, { ...state, minHeadroom: 2 }, NOW).allowance[1].light).toBe("yellow");
  });

  test("an old cached reading is unknown, not a light", () => {
    const old = { ...REPORT, read_at: { claude: NOW - 3 * H, codex: NOW - 3 * H } };
    const a = allowanceOf(old, catalog, { jobs: {} }, NOW);
    expect(a).toEqual({ allowance: null, allowanceError: "Usage Monitor's reading is 3h old" });
    expect(allowanceLines(a, false, NOW)).toEqual(["Allowance: unknown (Usage Monitor's reading is 3h old)"]);
    // Only Claude's is old: Codex still has a light.
    const mixed = allowanceOf({ ...REPORT, read_at: { claude: NOW - 3 * H, codex: NOW } }, catalog, { jobs: {} }, NOW);
    expect(allowanceLines(mixed, false, NOW)[0]).toBe("Claude: unknown (reading is 3h old)");
    expect(mixed.allowance[0]).toMatchObject({ light: null, stale: true });
  });

  test("an empty report is unknown", () => {
    expect(allowanceOf({}, catalog, { jobs: {} }, NOW)).toEqual({ allowance: null, allowanceError: "Usage Monitor has no readings yet" });
  });

  describe("reading the bridge, and the summary", () => {
    let home;
    const bridgeDir = () => join(home, "mods", "usage-monitor");
    const fakeBridge = (code) => { mkdirSync(bridgeDir(), { recursive: true }); writeFileSync(join(bridgeDir(), "bridge.js"), code); };
    beforeAll(() => { home = mkdtempSync(join(tmpdir(), "uq-allow-")); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test("no Usage Monitor, a failing bridge, a hung one, and a working one", () => {
      expect(readCachedReport(home)).toEqual({ error: "Usage Monitor isn't installed" });
      fakeBridge(`console.error("boom: no cache"); process.exit(1);`);
      expect(readCachedReport(home)).toEqual({ error: "Usage Monitor's bridge failed: boom: no cache" });
      fakeBridge(`setTimeout(() => {}, 10_000);`);
      expect(readCachedReport(home, 300)).toEqual({ error: "Usage Monitor's bridge didn't answer in time" });
      fakeBridge(`if (!process.argv.includes("--cached")) process.exit(3); console.log(JSON.stringify({ report: ${JSON.stringify(REPORT)} }));`);
      expect(readCachedReport(home)).toEqual({ report: REPORT });
    });

    test("status shows allowance after the counts, and in --json", () => {
      const base = join(home, "usage-queue");
      mkdirSync(base, { recursive: true });
      writeFileSync(join(base, "state.json"), JSON.stringify({ jobs: {}, paused: true }));
      const cli = (readReport, ...argv) => { const lines = []; run(["status", ...argv], { base, out: (l) => lines.push(l), now: NOW, readReport }); return lines; };
      const seen = [];
      const ok = (h) => { seen.push(h); return { report: REPORT }; };
      expect(cli(ok)).toEqual([
        "Nothing queued or running",
        "Claude: green (Ready) · 62% left of 5h session, resets in 2h · brake at 25%",
        "Codex: red (Not yet) · 12% left of Weekly, resets in 2d 5h · brake at 15%",
        "Auto launches are paused",
      ]);
      expect(seen[0]).toBe(home); // the app home, beside usage-queue/
      const json = JSON.parse(cli(ok, "--json").join("\n"));
      expect(json.allowance[0]).toMatchObject({ agent: "claude", light: "green", left: 62, window: "5h session", resetsAt: NOW + 2 * H, reserve: 25 });
      expect(json).toMatchObject({ paused: true });
      expect("allowanceError" in json).toBe(false);
      // A reader that throws never fails the command.
      const lines = [];
      expect(run(["status", "--json"], { base, out: (l) => lines.push(l), now: NOW, readReport: () => { throw new Error("nope"); } })).toBe(0);
      expect(JSON.parse(lines.join("\n"))).toMatchObject({ allowance: null, allowanceError: "couldn't read it (nope)" });
    });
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

  test("list's repoName and route ignore an edited job's old launch", () => {
    const state = { jobs: { docs: { approval: { hash: "old", route },
      launched: { hash: "old", at: 1, route, pr: { mode: "merge", phase: "merged", number: 3, url: "https://github.com/o/old-repo/pull/3" } } } } };
    writeFileSync(join(base, "state.json"), JSON.stringify(state));
    try {
      const docs = JSON.parse(cli("list", "--json").out).jobs.find((j) => j.id === "docs");
      expect(docs.repoName).toBe("repo");
      expect(docs).toMatchObject({ agent: null, model: null, effort: null });
      expect(cli("list").out).not.toContain("Claude · Sonnet · medium");
      expect(JSON.parse(cli("status", "docs", "--json").out).repoName).toBe("repo");
    } finally { rmSync(join(base, "state.json"), { force: true }); }
  });

  test("list shows a time, model and effort on allocated jobs: unfinished first, finished newest first; status shows times too", () => {
    const H = 3_600_000;
    const hashOf = (id) => new Bun.CryptoHasher("sha256").update(readFileSync(join(base, "jobs", `${id}.json`), "utf8")).digest("hex").slice(0, 16);
    const launched = (id, l, r = route) => {
      const hash = hashOf(id);
      return { createdAt: NOW - 50 * H, approval: { hash, route: r }, launched: { hash, at: NOW - 4 * H, route: r, branch: "b", folder: "/f", ...l } };
    };
    const agyRoute = { agent: "agy", model: "gemini-4-neon", effort: "high" };
    const codexRoute = { agent: "codex", model: "gpt-6.2-astra", effort: "xhigh" };
    cli("add", "--prompt", "Old", "--repo", repo, "--id", "t-old", "--priority", "1");
    cli("add", "--prompt", "New", "--repo", repo, "--id", "t-new", "--priority", "5");
    cli("add", "--prompt", "Run", "--repo", repo, "--id", "t-run", "--priority", "4");
    const state = { jobs: {
      docs: { createdAt: NOW - 3 * H },
      publish: { createdAt: NOW - 2 * H, approval: { hash: hashOf("publish"), route: codexRoute, auto: true } },
      "t-old": launched("t-old", { finishedAt: NOW - 7 * 24 * H }),
      "t-new": launched("t-new", { pr: { mode: "merge", phase: "merged", number: 9, changedAt: NOW - 2 * H } }, agyRoute),
      "t-run": launched("t-run", {}),
    } };
    writeFileSync(join(base, "state.json"), JSON.stringify(state));
    try {
      const recent = JSON.parse(cli("list", "--json").out);
      expect(recent.jobs.map((j) => j.id)).not.toContain("t-old");
      expect(recent.hiddenDone).toBe(1);
      expect(cli("list").out).toEndWith("1 done more than 2 days ago not shown: list --all shows them.");
      const { jobs, hiddenDone } = JSON.parse(cli("list", "--all", "--json").out);
      expect(hiddenDone).toBe(0);
      const ids = jobs.map((j) => j.id);
      expect(ids.slice(-2)).toEqual(["t-new", "t-old"]);
      expect(ids.indexOf("t-run")).toBeLessThan(ids.indexOf("t-new"));
      expect(jobs.every((j) => typeof j.at === "number" && j.when)).toBe(true);
      const byId = Object.fromEntries(jobs.map((j) => [j.id, j]));
      expect(byId.docs).toMatchObject({ at: NOW - 3 * H, atKind: "queued", when: "queued 3h ago", agent: null, model: null, effort: null });
      expect(byId.publish).toMatchObject({ phase: "waiting", agent: "codex", model: "gpt-6.2-astra", effort: "xhigh" });
      expect(byId["t-run"]).toMatchObject({ at: NOW - 4 * H, atKind: "launched", when: "working for 4h", agent: "claude", model: "sonnet", effort: "medium" });
      expect(byId["t-new"]).toMatchObject({ at: NOW - 2 * H, atKind: "finished", when: "merged 2h ago", agent: "agy", model: "gemini-4-neon", effort: "high" });
      expect(byId["t-old"]).toMatchObject({ atKind: "finished", when: "finished 7d ago", agent: "claude", model: "sonnet", effort: "medium" });

      const text = cli("list", "--all").out;
      expect(text).toContain("Needs allocation: open it in the queue to size and launch it · queued 3h ago\n");
      expect(text).toContain("Waits for docs, which isn't launched yet · queued 2h ago · Codex · GPT-6.2 Astra · xhigh");
      expect(text).toContain("Merged repo#9 · merged 2h ago · Antigravity · Gemini Neon · high");
      expect(text).toContain("Working · working for 4h · Claude · Sonnet · medium");
      expect(text.indexOf("t-new")).toBeLessThan(text.indexOf("t-old"));

      expect(JSON.parse(cli("status", "t-new", "--json").out)).toMatchObject({ at: NOW - 2 * H, atKind: "finished" });
      const st = cli("status", "t-new").out;
      expect(st).toContain("launched 4h ago (");
      expect(st).toContain("merged 2h ago (");
      expect(cli("status", "docs").out).toContain("queued 3h ago (");

      // Custom catalog.json labels apply to list's text output while --json keeps the raw ids.
      writeFileSync(join(base, "catalog.json"), JSON.stringify({
        agents: [{ id: "codex", models: [{ id: "gpt-6.2-astra", label: "Astra Custom", tier: "big" }] }],
      }));
      expect(cli("list").out).toContain("Codex · Astra Custom · xhigh");
      expect(JSON.parse(cli("list", "--json").out).jobs.find((j) => j.id === "publish"))
        .toMatchObject({ agent: "codex", model: "gpt-6.2-astra", effort: "xhigh" });
    } finally {
      rmSync(join(base, "state.json"), { force: true });
      rmSync(join(base, "catalog.json"), { force: true });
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

  test("status with no id, or summary, prints the queue at a glance", () => {
    const H = 3_600_000;
    const hash = (id) => new Bun.CryptoHasher("sha256").update(readFileSync(join(base, "jobs", `${id}.json`), "utf8")).digest("hex").slice(0, 16);
    cli("add", "--prompt", "Add GPS view", "--repo", repo, "--id", "s-done");
    cli("add", "--prompt", "Fix login", "--repo", repo, "--id", "s-pr");
    const launched = (id, l) => ({ approval: { hash: hash(id), route }, launched: { hash: hash(id), at: NOW - 3 * H, ...l } });
    writeFileSync(join(base, "state.json"), JSON.stringify({ jobs: {
      "s-done": launched("s-done", { pr: { mode: "merge", phase: "merged", number: 36, url: "https://github.com/o/london-game/pull/36", changedAt: NOW - 2 * H } }),
      "s-pr": launched("s-pr", { pr: { mode: "review", phase: "needs-you", number: 7, url: "https://github.com/o/app/pull/7" } }),
    } }));
    try {
      const a = cli("status"), b = cli("summary");
      expect(a.code).toBe(0);
      expect(a.out).toBe(b.out);
      const lines = a.out.split("\n");
      expect(lines[0]).toStartWith("1 needs you · ");
      expect(lines[0]).toEndWith(" · 1 done today");
      // No Usage Monitor in this app home: allowance is unknown, and the summary carries on.
      expect(lines[1]).toBe("Allowance: unknown (Usage Monitor isn't installed)");
      expect(lines[2]).toBe("- Fix login: PR app#7 needs you · launched 3h ago");
      expect(lines[3]).toBe("  → Review the PR https://github.com/o/app/pull/7");
      expect(lines.at(-1)).toBe("Done today: Add GPS view (london-game#36, 2h ago)");
      const json = JSON.parse(cli("status", "--json").out);
      expect(json).toMatchObject({ counts: { "needs-you": 1, done: 1 }, hiddenDone: 0, doneRecently: [{ id: "s-done", pr: "london-game#36" }],
        allowance: null, allowanceError: "Usage Monitor isn't installed", paused: false });
      expect(json.active[0]).toMatchObject({ id: "s-pr", phase: "needs-you", next: "Review the PR", prUrl: "https://github.com/o/app/pull/7", repoName: "app" });
      expect(JSON.parse(cli("summary", "--json").out)).toEqual(json);
      expect(cli("status", "s-pr").out).toContain("Fix login  (s-pr)");
      expect(cli("status", "a", "b").code).toBe(2);
    } finally {
      rmSync(join(base, "state.json"), { force: true });
      for (const id of ["s-done", "s-pr"]) rmSync(join(base, "jobs", `${id}.json`), { force: true });
    }
  });

  test("status of a job that isn't there, and usage errors", () => {
    expect(cli("status", "nope").code).toBe(1);
    expect(cli("add", "--repo", repo).code).toBe(2);
    expect(cli("frobnicate").code).toBe(2);
    expect(cli("--help").code).toBe(0);
  });
});

describe("status <id> with problems", () => {
  const NOW = Date.UTC(2026, 10, 30, 12);
  const dir = mkdtempSync(join(tmpdir(), "uq-cli-problems-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("shows the unresolved warning, the last error, its count and the log path; --json has problems", () => {
    const base = join(dir, "usage-queue");
    mkdirSync(join(base, "jobs"), { recursive: true });
    mkdirSync(join(base, "history"), { recursive: true });
    mkdirSync(join(base, "logs"), { recursive: true });
    writeFileSync(join(base, "jobs", "j.json"), JSON.stringify({ prompt: "Do it", repo: "~/r" }));
    const j = readJob("j", JSON.stringify({ prompt: "Do it", repo: "~/r" })).job;
    const hash = (j.hash = require("node:crypto").createHash("sha256").update(JSON.stringify({ prompt: "Do it", repo: "~/r" })).digest("hex").slice(0, 16));
    writeFileSync(join(base, "state.json"), JSON.stringify({ jobs: { j: {
      createdAt: 1,
      approval: { route: { agent: "claude", model: "sonnet", effort: "medium" }, auto: false, pr: "off" },
      launched: { at: NOW - 60_000, hash, branch: "b", folder: "/gone" },
      problems: { "gh-failed": { code: "gh-failed", message: "gh pr view: exited with code 1", since: NOW - 30_000, lastAt: NOW, count: 7 } },
    } } }));
    writeFileSync(join(base, "history", "2026-01-01.jsonl"), [
      JSON.stringify({ version: 1, at: NOW - 30_000, type: "warning", job: "j", code: "gh-failed", message: "gh pr view: exited with code 1", count: 1 }),
      JSON.stringify({ version: 1, at: NOW - 1000, type: "somethingnew", job: "j", extra: true }),
    ].join("\n") + "\n");
    writeFileSync(join(base, "logs", "j.log"), "x");

    const lines = [];
    expect(run(["status", "j"], { base, out: (l) => lines.push(l), now: NOW })).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("gh-failed");
    expect(text).toContain("×7");
    expect(text).toContain(`log: ${join(base, "logs", "j.log")}`);
    expect(text).toContain("somethingnew");

    const json = [];
    run(["status", "j", "--json"], { base, out: (l) => json.push(l), now: NOW });
    const parsed = JSON.parse(json.join("\n"));
    expect(parsed.problems).toEqual([{ code: "gh-failed", message: "gh pr view: exited with code 1", since: NOW - 30_000, count: 7 }]);
    expect(parsed.lastProblem).toMatchObject({ type: "warning", count: 7 });
    expect(parsed.log).toBe(join(base, "logs", "j.log"));

    const list = [];
    run(["status"], { base, out: (l) => list.push(l), now: NOW, readReport: () => ({ error: "none" }) });
    expect(list.join("\n")).toContain("⚠ 1 unresolved warning");
  });
});
