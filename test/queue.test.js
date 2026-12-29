import { describe, expect, test } from "bun:test";
import { DEFAULT_CATALOG, estimateArgv, launchArgv, mergeCatalog, poolFor, startArgs } from "../herdr-app/mods/usage-queue/catalog.js";
import { estimatePrompt, parseEstimate } from "../herdr-app/mods/usage-queue/estimate.js";
import {
  agentAllocation, agentLights, allocationFor, applyJobFields, classify, dueToLaunch, estimatorChoices, holdsSlot, jobFields, jobText, newestFirst, pinnedRoute, proposeRoute, readJob,
  routeStatus, STARTING_MS, takenSlots,
} from "../herdr-app/mods/usage-queue/queue.js";

const catalog = mergeCatalog(null);
const agent = (id) => catalog.agents.find((a) => a.id === id);

const pools = [
  { id: "claude", windows: [] },
  { id: "codex", windows: [] },
  { id: "antigravity/gemini-models", models: ["Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Hydrogen"], windows: [] },
  { id: "antigravity/claude-and-gpt-models", models: ["Claude Opus 5.5", "Claude Sonnet 5.5"], windows: [] },
];
const j = (light, extra = {}) => ({ light, waste: 0, headroom: 30, urgency: 0, reason: light, ...extra });

describe("catalog", () => {
  test("Antigravity models find their group's pool", () => {
    expect(poolFor(agent("agy"), "gemini-4-neon", pools).id).toBe("antigravity/gemini-models");
    expect(poolFor(agent("agy"), "claude-opus-5-5", pools).id).toBe("antigravity/claude-and-gpt-models");
    expect(poolFor(agent("claude"), "opus", pools).id).toBe("claude");
  });

  test("a version number on one side only doesn't stop an Antigravity match", () => {
    const listing = (...models) => models.map((m, i) => ({ id: `antigravity/${i}`, models: [m], windows: [] }));
    expect(poolFor(agent("agy"), "gemini-4-neon", listing("Gemini 4 Neon")).id).toBe("antigravity/0");
    const versioned = mergeCatalog({ agents: [{ id: "agy", models: [{ id: "neon", label: "Gemini 4 Neon" }] }] });
    const old = versioned.agents.find((a) => a.id === "agy");
    expect(poolFor(old, "neon", listing("Gemini Neon")).id).toBe("antigravity/0");
    // An exact name wins; two versions of a name in different pools match neither.
    expect(poolFor(old, "neon", listing("Gemini 5 Neon", "Gemini 4 Neon")).id).toBe("antigravity/1");
    expect(poolFor(old, "neon", listing("Gemini 5 Neon", "Gemini Neon"))).toBeNull();
  });

  test("an allocation saved with a retired model runs on its replacement", () => {
    expect(poolFor(agent("agy"), "gemini-3.8-flash", pools).id).toBe("antigravity/gemini-models");
    expect(launchArgv(agent("agy"), "gemini-3.8-flash", "high")).toEqual(["agy", "--model", "gemini-helium-high"]);
    const job = { id: "old", hash: "h", agents: ["agy"], priority: 3 };
    const route = { agent: "agy", model: "gemini-3.8-flash", effort: "high" };
    const state = { jobs: { old: { approval: { hash: "h", auto: true, route } } } };
    expect(dueToLaunch([job], state, catalog, pools, { "antigravity/gemini-models": j("yellow") })).toEqual([job]);
  });

  test("launch and estimate commands", () => {
    expect(launchArgv(agent("claude"), "sonnet", "medium")).toEqual(["claude", "--model", "sonnet", "--effort", "medium"]);
    expect(launchArgv(agent("codex"), "gpt-6.2-sol", "high"))
      .toEqual(["codex", "--no-daemon", "--model", "gpt-6.2-sol", "-c", 'model_reasoning_effort="high"']);
    expect(launchArgv(agent("agy"), "gemini-4-neon", "high")).toEqual(["agy", "--model", "gemini-4-neon-high"]);
    expect(estimateArgv(agent("claude"), "opus", "high", "P").at(-1)).toBe("P");
    expect(estimateArgv(agent("agy"), "gemini-4-neon", "high", 'say {"x":1}').at(-1)).toBe('--print=say {"x":1}');
  });

  test("the first message goes where each agent reads it", () => {
    const claude = launchArgv(agent("claude"), "sonnet", "medium");
    expect(startArgs(agent("claude"), claude, "Do it")).toEqual({ argv: claude, task: "Do it" });
    // agy refuses a plain prompt argument, which is how Herdr passes `task`.
    const agy = launchArgv(agent("agy"), "gemini-helium", "medium");
    expect(startArgs(agent("agy"), agy, "Do it\n--- then stop")).toEqual({
      argv: ["agy", "--model", "gemini-helium-medium", "--prompt-interactive=Do it\n--- then stop"],
    });
    expect(agy).toEqual(["agy", "--model", "gemini-helium-medium"]);
    expect(startArgs(agent("agy"), agy, undefined)).toEqual({ argv: agy, task: undefined });
  });

  test("permission profiles map to each agent's own flags", () => {
    expect(launchArgv(agent("claude"), "sonnet", "medium", "edit").slice(-2)).toEqual(["--permission-mode", "acceptEdits"]);
    expect(launchArgv(agent("claude"), "sonnet", "medium", "plan").slice(-2)).toEqual(["--permission-mode", "plan"]);
    expect(launchArgv(agent("codex"), "gpt-6.2-sol", "high", "edit").slice(-4))
      .toEqual(["--sandbox", "workspace-write", "--ask-for-approval", "on-request"]);
    expect(launchArgv(agent("codex"), "gpt-6.2-sol", "high", "plan").slice(-4))
      .toEqual(["--sandbox", "read-only", "--ask-for-approval", "never"]);
    expect(launchArgv(agent("agy"), "gemini-4-neon", "high", "edit").slice(-2)).toEqual(["--mode", "accept-edits"]);
    expect(launchArgv(agent("agy"), "gemini-4-neon", "high", "plan").slice(-2)).toEqual(["--mode", "plan"]);
  });

  test("an explicit profile cannot fall back to a custom agent's defaults", () => {
    const c = mergeCatalog({ agents: [{ id: "pi", name: "Pi", run: ["pi"], pool: "claude", models: [], efforts: [] }] });
    const route = { agent: "pi" };
    const judged = { claude: j("green") };
    expect(routeStatus(c, route, pools, judged).judgement.light).toBe("green");
    expect(routeStatus(c, route, pools, judged, "edit").judgement.reason).toContain("does not support");
    expect(proposeRoute(c, { routes: [route, { agent: "codex" }] }, pools, judged, "edit")).toEqual({ agent: "codex" });
    expect(() => launchArgv(c.agents.at(-1), null, null, "edit")).toThrow("permission profile");
    c.agents.at(-1).permissions = { edit: ["--my-permissions", "edit"] };
    expect(launchArgv(c.agents.at(-1), null, null, "edit")).toEqual(["pi", "--my-permissions", "edit"]);
  });

  test("an override replaces an agent's fields and can add agents", () => {
    const c = mergeCatalog({ agents: [{ id: "claude", run: ["my-claude"] }, { id: "pi", name: "Pi", run: ["pi"], models: [], efforts: [] }] });
    expect(c.agents.find((a) => a.id === "claude").run).toEqual(["my-claude"]);
    expect(c.agents.find((a) => a.id === "claude").models.length).toBe(3);
    expect(c.agents.at(-1).id).toBe("pi");
  });
});

describe("jobs", () => {
  test("a job file round-trips", () => {
    const text = jobText({ title: "Flaky tests", prompt: "Fix them", repo: "~/Code/app", agents: ["claude", "codex"], priority: 2 });
    const { job } = readJob("flaky", text);
    expect(job).toMatchObject({ id: "flaky", title: "Flaky tests", repo: "~/Code/app", agents: ["claude", "codex"], priority: 2, after: null });
    expect(text).not.toContain("after");
    expect(job.permissions).toBe("default");
    expect(text).not.toContain("permissions");
  });

  test("permission profiles round-trip and an unknown name is rejected", () => {
    const text = jobText({ title: "Plan", prompt: "Inspect it", repo: "/repo", permissions: "plan" });
    expect(readJob("plan", text).job.permissions).toBe("plan");
    expect(readJob("bad", text.replace('"plan"', '"bypass"')).error).toContain("Permissions");
  });

  test("a job file keeps the job it waits for", () => {
    const text = jobText({ title: "Asia", prompt: "Map", repo: "~/Code/app", agents: ["codex"], priority: 2, after: "tunnels-1" });
    expect(readJob("asia", text).job.after).toBe("tunnels-1");
  });

  test("editing a job rewrites the form's fields and keeps the rest", () => {
    const raw = { title: "Old", prompt: "Old prompt", repo: "/old", model: { claude: "opus" }, permissions: "plan", after: "x-1",
      base: { ref: "main" }, where: { worktree: { repo: "/old", branch: "b" } } };
    const fields = { title: "New", prompt: "New prompt", repo: "~/Code/new", agents: ["codex"], priority: 1, pr: "review" };
    const { job } = readJob("j", JSON.stringify(applyJobFields(raw, fields)));
    expect(job).toMatchObject({ title: "New", prompt: "New prompt", repo: "~/Code/new", agents: ["codex"], priority: 1,
      pr: "review", permissions: "default", after: null, model: { claude: "opus" } });
    expect(raw.where.worktree.branch).toBe("b");
    expect(raw).not.toHaveProperty("title");
    expect(raw).not.toHaveProperty("repo");
  });

  test("a job's form fields round-trip, a saved allocation's wait and PR mode counting", () => {
    const text = jobText({ title: "Asia", prompt: "Map", repo: "~/Code/app", agents: ["codex"], priority: 2, pr: "off", permissions: "edit", after: "t-1" });
    const { job } = readJob("asia", text);
    job.hash = "h";
    expect(jobFields(job, { jobs: {} })).toEqual({ title: "Asia", prompt: "Map", repo: "~/Code/app", agents: ["codex"],
      priority: 2, pr: "off", permissions: "edit", after: "t-1" });
    const state = { jobs: { asia: { approval: { hash: "h", route: { agent: "codex" }, pr: "merge", after: null } } } };
    expect(jobFields(job, state)).toMatchObject({ pr: "merge", after: null });
    expect(readJob("asia", JSON.stringify(applyJobFields(JSON.parse(text), jobFields(job, { jobs: {} })))).job)
      .toMatchObject({ title: "Asia", permissions: "edit", after: "t-1" });
  });

  test("a job without a prompt or repo is an error", () => {
    expect(readJob("x", "{}").error).toContain("prompt");
    expect(readJob("x", '{"prompt":"p"}').error).toContain("repository");
    expect(readJob("x", "nope").error).toContain("JSON");
  });

  test("a pinned model and effort make a route", () => {
    const { job } = readJob("x", JSON.stringify({ prompt: "p", repo: "/r", agents: ["claude"], model: { claude: "sonnet" }, effort: { claude: "low" } }));
    expect(pinnedRoute(catalog, job)).toMatchObject({ agent: "claude", model: "sonnet", effort: "low" });
  });

  describe("agentAllocation", () => {
    const file = (extra = {}) => ({ prompt: "p", repo: "/r", agents: ["claude"], model: { claude: "sonnet" }, effort: { claude: "medium" },
      launch: "auto", pr: "review", after: "first", allocate: true, ...extra });
    const job = (extra) => ({ ...readJob("x", JSON.stringify(file(extra))).job, hash: "h1" });
    const on = { agentAllocate: true, jobs: {} };

    test("with the setting on, saves the file's route, Auto, PR mode and wait", () => {
      expect(agentAllocation(job(), on, catalog, 7)).toEqual({
        at: 7, hash: "h1", route: expect.objectContaining({ agent: "claude", model: "sonnet", effort: "medium" }),
        auto: true, pr: "review", after: "first", by: "agent",
      });
      expect(agentAllocation(job({ launch: "approve" }), on, catalog).auto).toBe(false);
    });

    test("nothing with the setting off, without allocate, when already allocated, or without a pinned route", () => {
      expect(agentAllocation(job(), { jobs: {} }, catalog)).toBe(null);
      expect(agentAllocation(job(), { ...on, agentAllocate: false }, catalog)).toBe(null);
      expect(agentAllocation(job({ allocate: undefined }), on, catalog)).toBe(null);
      expect(agentAllocation(job({ allocate: "yes" }), on, catalog)).toBe(null);
      expect(agentAllocation(job(), { ...on, jobs: { x: { approval: { hash: "old" } } } }, catalog)).toBe(null);
      expect(agentAllocation(job({ effort: {} }), on, catalog)).toBe(null);
      expect(agentAllocation(job({ model: { claude: "nope" } }), on, catalog)).toBe(null);
    });
  });

  test("all unlaunched jobs share one priority-sorted queue, including jobs with stale allocations", () => {
    const jobs = [
      { id: "a", hash: "h1", priority: 2, createdAt: 1 },
      { id: "b", hash: "h2", priority: 1, createdAt: 2 },
      { id: "c", hash: "h3", priority: 1, createdAt: 3 },
      { id: "d", hash: "h4", priority: 1, createdAt: 4 },
    ];
    const route = { agent: "claude", model: "sonnet", effort: "medium", size: "l" };
    const state = { jobs: {
      a: { approval: { hash: "h1", route } },
      b: { approval: { hash: "old", route }, launched: { hash: "old", at: 4 } },
      d: { approval: { hash: "h4", route }, launched: { hash: "h4", at: 5 } },
    } };
    const lists = classify(jobs, state);
    expect(lists.queued.map((x) => x.id)).toEqual(["b", "c", "a"]);
    expect(lists.launched.map((x) => x.id)).toEqual(["d"]);
    expect(allocationFor(jobs[0], state).route.size).toBe("l");
    expect(allocationFor(jobs[1], state)).toBe(null);
    expect(allocationFor(jobs[2], state)).toBe(null);
  });
});

describe("choices", () => {
  const judged = {
    claude: j("yellow", { headroom: 40 }),
    codex: j("green", { waste: 30, urgency: 5 }),
    "antigravity/gemini-models": j("red"),
    "antigravity/claude-and-gpt-models": j("yellow", { headroom: 10 }),
  };

  test("agent lights take the best pool", () => {
    const lights = agentLights(catalog, pools, judged);
    expect(lights.map((l) => [l.agent.id, l.judgement.light])).toEqual([["claude", "yellow"], ["codex", "green"], ["agy", "yellow"]]);
  });

  test("the suggested estimator is the green big model; red ones can't be picked", () => {
    const { choices, suggested } = estimatorChoices(catalog, pools, judged);
    expect(suggested.agent.id).toBe("codex");
    expect(choices.find((c) => c.model.id === "gemini-4-neon").usable).toBe(false);
  });

  test("the proposal goes to the greenest route", () => {
    const estimate = { recommended: "claude", routes: [
      { agent: "claude", model: "sonnet", effort: "medium", size: "m", why: "" },
      { agent: "codex", model: "gpt-6.2-sol", effort: "high", size: "m", why: "" },
    ] };
    expect(proposeRoute(catalog, estimate, pools, judged).agent).toBe("codex");
    const allYellow = { ...judged, codex: j("yellow", { headroom: 60 }) };
    expect(proposeRoute(catalog, estimate, pools, allYellow).agent).toBe("claude");
  });
});

describe("dueToLaunch", () => {
  const route = (agent, model) => ({ agent, model, effort: "medium" });
  const jobs = [
    { id: "a", hash: "a", priority: 1, createdAt: 1 },
    { id: "b", hash: "b", priority: 2, createdAt: 2 },
    { id: "c", hash: "c", priority: 3, createdAt: 3 },
    { id: "m", hash: "m", priority: 1, createdAt: 4 },
  ];
  const state = (extra = {}) => ({ jobs: {
    a: { approval: { hash: "a", auto: true, route: route("claude", "sonnet") } },
    b: { approval: { hash: "b", auto: true, route: route("claude", "opus") } },
    c: { approval: { hash: "c", auto: true, route: route("codex", "gpt-6.2-sol") } },
    m: { approval: { hash: "m", auto: false, route: route("codex", "gpt-6.2-sol") } },
  }, ...extra });
  const judged = (claude, codex) => ({ claude: j(claude), codex: j(codex) });

  test("one per pool, by priority; manual jobs never", () => {
    expect(dueToLaunch(jobs, state(), catalog, pools, judged("yellow", "green")).map((x) => x.id)).toEqual(["a", "c"]);
  });

  test("nothing on red, and nothing while paused", () => {
    expect(dueToLaunch(jobs, state(), catalog, pools, judged("red", "red"))).toEqual([]);
    expect(dueToLaunch(jobs, state({ paused: true }), catalog, pools, judged("green", "green"))).toEqual([]);
  });

  test("Auto skips jobs awaiting allocation, jobs edited since allocation, and launched jobs", () => {
    const s = state();
    delete s.jobs.a.approval;
    s.jobs.b.approval.hash = "old";
    s.jobs.c.launched = { hash: "c", at: 5 };
    expect(dueToLaunch(jobs, s, catalog, pools, judged("green", "green"))).toEqual([]);
  });

  test("a pool something launched on recently is left to settle", () => {
    const s = state();
    s.jobs.x = { launched: { pool: "claude", at: 1_000 } };
    expect(dueToLaunch(jobs, s, catalog, pools, judged("green", "red"), 1_000 + 5 * 60_000).map((x) => x.id)).toEqual([]);
    expect(dueToLaunch(jobs, s, catalog, pools, judged("green", "red"), 1_000 + 11 * 60_000).map((x) => x.id)).toEqual(["a"]);
  });

  test("a finished job's pool stops settling once a reading taken after it finished arrives", () => {
    const now = 1_000 + 5 * 60_000;
    const due = (s, readAt) => {
      const js = judged("green", "red");
      js.claude.readAt = readAt;
      return dueToLaunch(jobs, s, catalog, pools, js, now).map((x) => x.id);
    };
    const merged = state();
    merged.jobs.x = { launched: { pool: "claude", at: 1_000, pr: { mode: "merge", phase: "merged", changedAt: 3 * 60_000 } } };
    expect(due(merged, 2 * 60_000)).toEqual([]);           // reading from before the merge
    expect(due(merged, 4 * 60_000)).toEqual(["a"]);        // reading after it

    const open = state();
    open.jobs.x = { launched: { pool: "claude", at: 1_000, pr: { mode: "merge", phase: "in-review", changedAt: 3 * 60_000 } } };
    expect(due(open, 4 * 60_000)).toEqual([]);             // PR not merged: still settling

    const noPr = state();
    noPr.jobs.x = { launched: { pool: "claude", at: 1_000, finishedAt: 3 * 60_000 } };
    expect(due(noPr, 4 * 60_000)).toEqual(["a"]);
    noPr.jobs.x.launched.braked = { at: 3 * 60_000 };
    expect(due(noPr, 4 * 60_000)).toEqual([]);             // braked isn't finished

    const marked = state();
    marked.jobs.x = { launched: { pool: "claude", at: 1_000, markedFinishedAt: 3 * 60_000 } };
    expect(due(marked, 4 * 60_000)).toEqual(["a"]);
  });
});

describe("how many Auto jobs run at once", () => {
  const route = (agent, model) => ({ agent, model, effort: "medium" });
  // Two Antigravity models on separate pools, so the per-pool settle period doesn't hide the slot rule.
  const jobs = [
    { id: "neon", hash: "neon", priority: 1, createdAt: 1 },
    { id: "opus", hash: "opus", priority: 2, createdAt: 2 },
    { id: "neon2", hash: "neon2", priority: 3, createdAt: 3 },
  ];
  const state = (extra = {}) => ({ jobs: {
    neon: { approval: { hash: "neon", auto: true, route: route("agy", "gemini-4-neon") } },
    opus: { approval: { hash: "opus", auto: true, route: route("agy", "claude-opus-5-5") } },
    neon2: { approval: { hash: "neon2", auto: true, route: route("agy", "gemini-4-neon") } },
  }, ...extra });
  const judged = { "antigravity/gemini-models": j("green"), "antigravity/claude-and-gpt-models": j("green") };
  const due = (s, busy) => dueToLaunch(jobs, s, catalog, pools, judged, 0, undefined, busy).map((x) => x.id);

  test("one per agent by default; one per model when asked", () => {
    expect(due(state())).toEqual(["neon"]);
    expect(due(state({ parallel: "model" }))).toEqual(["neon", "opus"]);
  });

  test("a slot a running job holds is skipped", () => {
    expect(due(state(), new Set(["agy"]))).toEqual([]);
    expect(due(state({ parallel: "model" }), new Set(["agy · gemini-4-neon"]))).toEqual(["opus"]);
  });

  test("a launched job holds its slot while starting, working, waiting on a prompt or braked", () => {
    const now = 10 * 60_000;
    const entry = (extra = {}) => ({ launched: { route: route("claude", "sonnet"), at: now - 5 * 60_000, worked: true, ...extra } });
    expect(holdsSlot(entry(), "working", now)).toBe(true);
    expect(holdsSlot(entry(), "blocked", now)).toBe(true);
    expect(holdsSlot(entry(), "idle", now)).toBe(false);
    expect(holdsSlot(entry({ braked: { at: 1 } }), "idle", now)).toBe(true);
    expect(holdsSlot(entry({ worked: false, at: now - 30_000 }), undefined, now)).toBe(true);   // just launched
    expect(holdsSlot(entry({ worked: false, at: now - STARTING_MS }), undefined, now)).toBe(false);
    expect(holdsSlot(entry({ worked: false, at: now - 30_000 }), null, now)).toBe(false);       // agent gone
    // Resumed or restarted after a brake: starting again, even from a launch long ago.
    expect(holdsSlot(entry({ worked: false, resumedAt: now - 30_000 }), undefined, now)).toBe(true);
    expect(holdsSlot(entry({ worked: true, resumedAt: now - 30_000 }), "idle", now)).toBe(true);
    expect(holdsSlot(entry({ resumedAt: now - STARTING_MS }), "idle", now)).toBe(false);
    expect(holdsSlot(entry({ takenOver: true }), "working", now)).toBe(false);                   // you're driving
    expect(holdsSlot(entry({ markedFinishedAt: 1 }), "working", now)).toBe(false);
    expect(holdsSlot(entry({ pr: { phase: "merged" } }), "working", now)).toBe(false);
  });

  test("taken slots follow the mode", () => {
    const js = [{ id: "x" }, { id: "y" }];
    const s = (parallel) => ({ parallel, jobs: {
      x: { launched: { route: route("claude", "sonnet"), at: 0, worked: true } },
      y: { launched: { route: route("claude", "opus"), at: 0, worked: true } },
    } });
    expect([...takenSlots(js, s(), { x: "working", y: "idle" }).keys()]).toEqual(["claude"]);
    expect([...takenSlots(js, s("model"), { x: "working", y: "working" }).keys()]).toEqual(["claude · sonnet", "claude · opus"]);
  });
});

describe("estimate", () => {
  const job = { title: "T", repo: "/r", prompt: "Do it", agents: ["claude", "codex"] };

  test("the prompt lists only the job's agents", () => {
    const p = estimatePrompt(job, catalog, ["claude: green"]);
    expect(p).toContain("- claude (Claude)");
    expect(p).toContain("- codex (Codex)");
    expect(p).not.toContain("- agy");
  });

  test("parses Claude's JSON envelope and drops what the catalog doesn't know", () => {
    const answer = { recommended: "codex", routes: [
      { agent: "claude", model: "sonnet", effort: "medium", size: "s", why: "Small change." },
      { agent: "codex", model: "gpt-9", effort: "high", size: "m", why: "" },
      { agent: "agy", model: "gemini-4-neon", effort: "high", size: "m", why: "" },
    ] };
    const stdout = JSON.stringify({ type: "result", result: "Here you go:\n```json\n" + JSON.stringify(answer) + "\n```" });
    const e = parseEstimate(stdout, catalog, job.agents);
    expect(e.routes).toEqual([{ agent: "claude", model: "sonnet", effort: "medium", size: "s", why: "Small change." }]);
    expect(e.recommended).toBe("claude");
  });

  test("plain text output works too, and nothing usable throws", () => {
    const stdout = 'thinking...\n{"recommended":"claude","routes":[{"agent":"claude","model":"opus","effort":"high","size":"l","why":"Big."}]}';
    expect(parseEstimate(stdout, catalog, job.agents).routes[0].model).toBe("opus");
    expect(() => parseEstimate("no json here", catalog, job.agents)).toThrow();
  });
});

test("the default catalog has a big model per agent", () => {
  for (const a of DEFAULT_CATALOG.agents) expect(a.models.some((m) => m.tier === "big")).toBe(true);
});

describe("waiting for another job", () => {
  const { blockedBy, canWaitFor, isFinished, recentlyUnblocked } = require("../herdr-app/mods/usage-queue/queue.js");
  const route = { agent: "claude", model: "sonnet", effort: "medium" };
  const jobs = [
    { id: "a", hash: "a", priority: 1, createdAt: 1 },
    { id: "b", hash: "b", priority: 1, createdAt: 2 },
    { id: "c", hash: "c", priority: 1, createdAt: 3, after: "b" },
  ];
  const launched = (pr) => ({ approval: { hash: "x", route }, launched: { at: 1, pr } });

  test("a PR job is finished when its PR is merged; others when their agent stopped", () => {
    expect(isFinished(launched({ mode: "merge", phase: "in-review" }))).toBe(false);
    expect(isFinished(launched({ mode: "merge", phase: "merged" }))).toBe(true);
    expect(isFinished({ launched: { at: 1 } })).toBe(false);
    expect(isFinished({ launched: { at: 1, finishedAt: 2 } })).toBe(true);
    expect(isFinished({ launched: { at: 1, markedFinishedAt: 2 } })).toBe(true);
    expect(isFinished(launched({ mode: "merge", phase: "needs-you" }))).toBe(false);
    expect(isFinished({ launched: { at: 1, markedFinishedAt: 2, pr: { mode: "merge", phase: "needs-you" } } })).toBe(true);
  });

  test("blocked until the job it waits for is finished", () => {
    const state = { jobs: {
      a: launched({ mode: "merge", phase: "in-review" }),
      b: { approval: { hash: "b", route, after: "a" } },
    } };
    expect(blockedBy(jobs[1], jobs, state)).toMatchObject({ job: { id: "a" }, why: "hasn't had its PR merged yet" });
    state.jobs.a.launched.pr.phase = "merged";
    expect(blockedBy(jobs[1], jobs, state)).toBe(null);
  });

  test("the job file's \"after\" counts too, and a deleted job doesn't hold anything up", () => {
    expect(blockedBy(jobs[2], jobs, { jobs: {} }).why).toBe("isn't launched yet");
    expect(blockedBy({ id: "z", after: "gone" }, jobs, { jobs: {}, deleted: { gone: 5 } })).toBe(null);
  });

  test("an \"after\" that names no job, deleted or not, holds the job and says why", () => {
    const wait = blockedBy({ id: "z", after: "typo" }, jobs, { jobs: {}, deleted: { gone: 5 } });
    expect(wait).toMatchObject({ job: { id: "typo", title: "typo" }, missing: true });
    expect(wait.why).toContain("no job file has that name");
  });

  test("Auto doesn't launch a job whose \"after\" names no job, but does once it was deleted", () => {
    const state = { jobs: { z: { approval: { hash: "z", auto: true, route } } } };
    const z = { id: "z", hash: "z", priority: 1, createdAt: 9, after: "typo" };
    const judged = { claude: { light: "green", waste: 30, headroom: 40, urgency: 5 } };
    expect(dueToLaunch([z], state, catalog, pools, judged)).toEqual([]);
    state.deleted = { typo: 1 };
    expect(dueToLaunch([z], state, catalog, pools, judged).map((j) => j.id)).toEqual(["z"]);
  });

  test("clearing a file dependency overrides it until the file changes", () => {
    const state = { jobs: { c: { approval: { hash: "c", route, after: null } } } };
    expect(blockedBy(jobs[2], jobs, state)).toBe(null);
    expect(blockedBy({ ...jobs[2], hash: "edited" }, jobs, state).job.id).toBe("b");
  });

  test("no loops: a job can't wait for one that waits for it", () => {
    const state = { jobs: { b: { approval: { hash: "b", route, after: "a" } } } };
    // a can't wait for b (b waits for a) or c (c waits for b, which waits for a); c can wait for either.
    expect(canWaitFor(jobs[0], jobs, state).map((j) => j.id)).toEqual([]);
    expect(canWaitFor(jobs[2], jobs, state).map((j) => j.id)).toEqual(["a", "b"]);
  });

  test("a merge clears and briefly highlights only the immediate follow-up in a three-job chain", () => {
    const state = { jobs: {
      a: launched({ mode: "merge", phase: "in-review" }),
      b: { approval: { hash: "b", auto: true, route, after: "a" } },
      c: { approval: { hash: "c", auto: true, route } },
    } };
    const judged = { claude: { light: "green", waste: 30, headroom: 40, urgency: 5 } };
    const now = 1_000_000;
    const due = () => dueToLaunch(jobs, state, catalog, pools, judged, now).map((j) => j.id);
    expect(due()).toEqual([]);
    expect(recentlyUnblocked(jobs[1], jobs, state, now)).toBeNull();
    Object.assign(state.jobs.a.launched.pr, { phase: "merged", changedAt: now });
    expect(due()).toEqual(["b"]);
    expect(recentlyUnblocked(jobs[1], jobs, state, now)?.job.id).toBe("a");
    expect(blockedBy(jobs[2], jobs, state)).toMatchObject({ job: { id: "b" }, label: "Prerequisite queued" });
    expect(recentlyUnblocked(jobs[2], jobs, state, now)).toBeNull();
    expect(recentlyUnblocked(jobs[1], jobs, state, now + 91_000)).toBeNull();
    state.jobs.b.launched = { hash: "b", at: now, pr: { mode: "merge", phase: "merged", changedAt: now + 91_000 } };
    expect(blockedBy(jobs[2], jobs, state)).toBeNull();
    expect(recentlyUnblocked(jobs[2], jobs, state, now + 91_000)?.job.id).toBe("b");
  });
});

describe("choosing by hand", () => {
  const { defaultRoute, routeOptions } = require("../herdr-app/mods/usage-queue/queue.js");
  test("each agent starts at its mid-tier model and medium effort", () => {
    expect(defaultRoute(catalog, "claude")).toMatchObject({ agent: "claude", model: "sonnet", effort: "medium" });
    expect(defaultRoute(catalog, "codex")).toMatchObject({ model: "gpt-6.2-sol", effort: "medium" });
    expect(defaultRoute(catalog, "nope")).toBe(null);
  });

  test("every agent of the job can be picked, with or without an estimate", () => {
    const job = { agents: ["claude", "codex"] };
    expect(routeOptions(catalog, job, null).map((r) => r.agent)).toEqual(["claude", "codex"]);
    const estimate = { routes: [{ agent: "codex", model: "gpt-6-luna", effort: "low", size: "s", why: "Small." }] };
    expect(routeOptions(catalog, job, estimate).map((r) => `${r.agent}:${r.model}`)).toEqual(["codex:gpt-6-luna", "claude:sonnet"]);
  });
});

test("by hand, the default is the agent with the most room when none is going to waste", () => {
  const { routeOptions } = require("../herdr-app/mods/usage-queue/queue.js");
  const judged = { claude: j("yellow", { headroom: 7 }), codex: j("yellow", { headroom: 36 }) };
  const routes = routeOptions(catalog, { agents: ["claude", "codex"] }, null);
  expect(proposeRoute(catalog, { routes, recommended: null }, pools, judged).agent).toBe("codex");
});

test("newestFirst puts the oldest job last", () => {
  const jobs = [{ id: "a", createdAt: 1 }, { id: "c", createdAt: 3 }, { id: "b", createdAt: 2 }];
  expect(newestFirst(jobs).map((j) => j.id)).toEqual(["c", "b", "a"]);
  expect(jobs.map((j) => j.id)).toEqual(["a", "c", "b"]);
});
