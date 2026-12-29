import { describe, expect, test } from "bun:test";
import { effortsOf, estimators, fitEffort, launchArgv, mergeCatalog, modelOf } from "../herdr-app/mods/usage-queue/catalog.js";
import { checkJob } from "../herdr-app/mods/usage-queue/cli.js";
import { LIST_FAILING_MS, LIST_OLD_MS, newestCache, noteAnswers, parseModels, staleLists, withModels } from "../herdr-app/mods/usage-queue/models.js";
import { defaultRoute, dueToLaunch, routeStatus } from "../herdr-app/mods/usage-queue/queue.js";
import { queuedStatus } from "../herdr-app/mods/usage-queue/sidebar.js";

const AGY = [
  "Fetching available models...",
  "gemini-4-neon-high\tGemini Neon (High)", "gemini-4-neon-xhigh\tGemini Neon (XHigh)", "gemini-4-neon-low\tGemini Neon (Low)",
  "gemini-4-carbon-medium\tGemini Carbon (Medium)", "gemini-4-carbon-high\tGemini Carbon (High)",
  "gemini-helium-high\tGemini Helium (High)", "gemini-pro-orchestrator\tOrchestrator (Carbon)",
].join("\n");
const level = (...efforts) => efforts.map((effort) => ({ effort }));
const CODEX = JSON.stringify({ models: [
  { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", priority: 9, supported_reasoning_levels: level("low", "max") },
  { slug: "gpt-7-astra", display_name: "GPT-7-Astra", visibility: "list", priority: 1, supported_reasoning_levels: level("low", "medium", "high", "persistent") },
  { slug: "codex-auto-review", display_name: "Codex Auto Review", visibility: "hide", priority: 2 },
] });
const claude = (id, name, section, family, effort_levels, extra) => ({ id, name, section, runtime: { family, effort_levels }, ...extra });
const CLAUDE = JSON.stringify({ catalog: { config: { models: [
  claude("claude-opus-5-6", "Opus 5.6", "main", "opus", ["low", "high"]),
  claude("claude-opus-5-5", "Opus 5.5", "overflow", "opus", ["low"]),
  claude("claude-haiku-4-5", "Haiku 4.5", "overflow", "haiku"),
  claude("claude-sonnet-4-6", "Sonnet 4.6", "deprecated", "sonnet", ["low"], { disabled: true }),
] } } });

const listed = (override = null) => withModels(mergeCatalog(override), { agents: {
  agy: { models: parseModels("agy", AGY) }, codex: { models: parseModels("codex", CODEX) }, claude: { models: parseModels("claude", CLAUDE) },
} });
const agent = (catalog, id) => catalog.agents.find((a) => a.id === id);
const ids = (a) => a.models.map((m) => m.id);

describe("the models agents list", () => {
  test("Antigravity: one model per name, with its efforts in order; none without an effort", () => {
    expect(parseModels("agy", AGY)).toEqual([
      { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "high", "xhigh"] },
      { id: "gemini-4-carbon", label: "Gemini Carbon", efforts: ["medium", "high"] },
      { id: "gemini-helium", label: "Gemini Helium", efforts: ["high"] },
    ]);
  });

  test("Codex: what its picker shows, in its order", () => {
    expect(parseModels("codex", CODEX)).toEqual([
      { id: "gpt-7-astra", label: "GPT-7 Astra", efforts: ["low", "medium", "high"] },
      { id: "gpt-6-luna", label: "GPT-6 Luna", efforts: ["low", "max"] },
    ]);
  });

  test("Claude: the newest of each family goes by its alias", () => {
    expect(parseModels("claude", CLAUDE)).toEqual([
      { id: "opus", label: "Opus 5.6", efforts: ["low", "high"] }, { id: "haiku", label: "Haiku 4.5" },
    ]);
  });

  test("Claude: the account cache fetched last is used", () => {
    const at = (fetchedAt) => JSON.stringify({ fetchedAt });
    expect(newestCache([at(1), "broken", at(3), null, at(2)])).toEqual({ text: at(3), at: 3 });
    expect(newestCache([])).toBeNull();
  });

  test("an unreadable or empty answer is no list, so the built-in models stay", () => {
    for (const format of ["agy", "codex", "claude", "other"]) expect(parseModels(format, "Please sign in")).toBeNull();
    expect(withModels(mergeCatalog(null), null)).toEqual(mergeCatalog(null));
    expect(withModels(mergeCatalog(null), { agents: { codex: { models: [] } } })).toEqual(mergeCatalog(null));
  });

  test("replace the catalog's, which still sets tiers; new ones get a tier from their name", () => {
    const catalog = listed({ agents: [{ id: "codex", models: [{ id: "gpt-6-luna", label: "Old", tier: "mid" }, { id: "gone", label: "Gone", tier: "big" }] }] });
    expect(agent(catalog, "codex").models.map((m) => [m.id, m.tier])).toEqual([["gpt-7-astra", "big"], ["gpt-6-luna", "mid"]]);
    expect(estimators(catalog).map((e) => e.model.id)).toEqual(["opus", "gpt-7-astra", "gemini-4-neon", "gemini-4-carbon"]);
    expect(launchArgv(agent(catalog, "agy"), "gemini-3.8-flash", "high")).toEqual(["agy", "--model", "gemini-helium-high"]);
  });

  test("an override with list: null keeps its own models", () => {
    const own = listed({ agents: [{ id: "codex", list: null, models: [{ id: "mine", label: "Mine", tier: "big" }] }] });
    expect(ids(agent(own, "codex"))).toEqual(["mine"]);
  });

  test("efforts follow the model", () => {
    const catalog = listed(), codex = agent(catalog, "codex"), agy = agent(catalog, "agy");
    expect(effortsOf(codex, "gpt-6-luna")).toEqual(["low", "max"]);
    expect(effortsOf(agent(catalog, "claude"), "haiku")).toEqual(agent(catalog, "claude").efforts);
    expect(fitEffort(agy, "gemini-4-carbon", "xhigh")).toBe("high");
    expect(fitEffort(agy, "gemini-4-carbon", "low")).toBe("medium");
    expect(effortsOf(codex, defaultRoute(catalog, "codex").model)).toContain(defaultRoute(catalog, "codex").effort);
    const job = (model, effort) => checkJob("j", JSON.stringify({ about: "t", prompt: "p", agents: ["agy"], where: { worktree: { repo: "/r" } },
      model: { agy: model }, effort: { agy: effort } }), { catalog }).errors;
    expect(job("gemini-4-carbon", "high")).toEqual([]);
    expect(job("gemini-4-carbon", "xhigh")[0]).toContain('no effort "xhigh" for gemini-4-carbon');
  });

  test("a withdrawn model never launches and says why", () => {
    const catalog = listed();
    const route = { agent: "codex", model: "gpt-6.2-sol", effort: "high" };
    const pools = [{ id: "codex", windows: [] }], judged = { codex: { light: "green" } };
    expect(modelOf(agent(catalog, "codex"), route.model)).toBeNull();
    const { judgement } = routeStatus(catalog, route, pools, judged);
    expect(judgement).toMatchObject({ light: "red", reason: "Codex no longer offers gpt-6.2-sol: choose another model" });
    const allocation = { hash: "h", auto: true, route };
    expect(dueToLaunch([{ id: "a", hash: "h", agents: ["codex"], priority: 3 }], { jobs: { a: { approval: allocation } } }, catalog, pools, judged)).toEqual([]);
    expect(queuedStatus({ allocation, judgement }).text).toBe("Auto · model unavailable");
  });

  test("a model of unknown size is mid until `tiers` sets it; Gemini isn't a mini", () => {
    const lists = { agents: { agy: { models: [{ id: "gemini-xenon", label: "Gemini Xenon" }] } } };
    const model = (override) => agent(withModels(mergeCatalog(override), lists), "agy").models[0];
    expect(model(null)).toMatchObject({ tier: "mid", unsized: true });
    const sized = model({ agents: [{ id: "agy", tiers: { "gemini-xenon": "big" } }] });
    expect(sized.tier).toBe("big");
    expect(sized.unsized).toBeUndefined();
    expect(listed().agents.flatMap((a) => a.models).some((m) => m.unsized)).toBe(false);
  });
});

describe("warnings", () => {
  const catalog = mergeCatalog(null);
  const agents = [{ id: "agy", name: "Antigravity" }];
  const models = [{ id: "gemini-xenon", label: "Gemini Xenon" }];
  const T = Date.parse("2026-12-29T12:00:00Z");

  test("a list that stops being readable is kept, and warned about after 24 hours until it works", () => {
    let { saved } = noteAnswers(catalog, null, [{ id: "agy", models }], T);
    ({ saved } = noteAnswers(catalog, saved, [{ id: "agy", models: null }], T + 1000));
    ({ saved } = noteAnswers(catalog, saved, [{ id: "agy", models: null }], T + 5000));
    expect(saved.agents.agy).toMatchObject({ at: T, models, failingSince: T + 1000 });
    expect(staleLists(agents, saved, T + LIST_FAILING_MS)).toEqual([]);
    expect(staleLists(agents, saved, T + 1000 + LIST_FAILING_MS)).toEqual([{ id: "agy", message: "Antigravity's model list hasn't updated since 2026-12-29" }]);
    expect(staleLists([], saved, T + 1000 + LIST_FAILING_MS)).toEqual([]); // no longer installed
    ({ saved } = noteAnswers(catalog, saved, [{ id: "agy", models }], T + LIST_FAILING_MS * 2));
    expect(staleLists(agents, saved, T + LIST_FAILING_MS * 2)).toEqual([]);
  });

  test("one never readable is warned about too", () => {
    const { saved } = noteAnswers(catalog, null, [{ id: "agy", models: null }], T);
    expect(staleLists(agents, saved, T + LIST_FAILING_MS)[0].message).toBe("Antigravity's model list can't be read");
    expect(withModels(catalog, saved)).toEqual(catalog);
  });

  test("a readable cache that its agent stopped renewing goes stale after a week", () => {
    const { saved } = noteAnswers(catalog, null, [{ id: "claude", models: parseModels("claude", CLAUDE), at: T }], T + LIST_OLD_MS);
    const asked = [{ id: "claude", name: "Claude" }];
    expect(staleLists(asked, saved, T + LIST_OLD_MS - 1)).toEqual([]);
    expect(staleLists(asked, saved, T + LIST_OLD_MS)).toHaveLength(1);
  });

  test("a new model of unknown size is mentioned once, even after a failed check", () => {
    const first = noteAnswers(catalog, null, [{ id: "agy", models }], T);
    expect(first.unsized.map((u) => [u.agent.id, u.models.map((m) => m.id)])).toEqual([["agy", ["gemini-xenon"]]]);
    const failed = noteAnswers(catalog, first.saved, [{ id: "agy", models: null }], T + 1);
    expect(failed.unsized).toEqual([]);
    expect(noteAnswers(catalog, failed.saved, [{ id: "agy", models }], T + 2).unsized).toEqual([]);
  });
});
