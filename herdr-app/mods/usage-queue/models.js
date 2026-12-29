// Which models each agent offers, from the agent itself, so the choices follow what the provider
// ships. The mod asks hourly and saves the answers in `models.json`, which the CLI reads too.
// catalog.js's own models are the fallback until an agent has answered.
//
// Pure: text in, models out. store.js runs the commands.

import { day } from "./time.js";

/** Efforts a job can use, lowest first. Others (Codex's "persistent") don't suit an unattended job. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
/** How often to ask the agents for their models. */
export const MODELS_EVERY_MS = 60 * 60_000;
/** An agent that has given no readable list for this long gets a warning. */
export const LIST_FAILING_MS = 24 * 60 * 60_000;
/** So does a cached list this old: a cache only renews when its agent runs, so it gets longer. */
export const LIST_OLD_MS = 7 * LIST_FAILING_MS;

const known = (efforts) => EFFORTS.filter((e) => (efforts ?? []).includes(e));

/** `agy models`: "gemini-4-neon-high<tab>Gemini Neon (High)", one line per model and effort. Models
 *  without an effort (Orchestrator) are left out: agy takes the effort as part of the model's name. */
function fromAgy(text) {
  const models = new Map();
  for (const line of text.split("\n")) {
    const [name, title] = line.split("\t").map((s) => s.trim());
    const match = title && name.match(/^(.+)-([a-z]+)$/);
    if (!match || !EFFORTS.includes(match[2])) continue;
    const [, id, effort] = match;
    if (!models.has(id)) models.set(id, { id, label: title.replace(/\s*\([^)]*\)$/, ""), efforts: [] });
    models.get(id).efforts.push(effort);
  }
  return [...models.values()];
}

/** `codex debug models`: JSON; the ones its own picker lists. */
function fromCodex(text) {
  return (JSON.parse(text).models ?? []).filter((m) => m?.slug && m.visibility === "list")
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
    .map((m) => ({
      id: m.slug, label: String(m.display_name ?? m.slug).replace(/^(GPT-[\d.]+)-/, "$1 "),
      efforts: (m.supported_reasoning_levels ?? []).map((l) => l?.effort),
    }));
}

/** Claude Code's cached model catalog: the models its picker shows first. The newest of a family goes
 *  by its alias ("opus"), as saved allocations and job files do, so they follow it to new versions. */
function fromClaude(text) {
  const families = new Set();
  const models = [];
  for (const m of JSON.parse(text).catalog?.config?.models ?? []) {
    if (!m?.id || m.disabled) continue;
    const family = m.runtime?.family;
    const newest = Boolean(family) && !families.has(family);
    if (newest) families.add(family);
    if (!newest && m.section !== "main") continue;
    models.push({ id: newest ? family : m.id, label: m.name ?? m.id, efforts: m.runtime?.effort_levels });
  }
  return models;
}

/** The most recently fetched of some Claude Code model caches (texts), or null. By the time inside
 *  each file: Herdr's fs has no stat. Returns { text, at }. */
export function newestCache(texts) {
  const fetchedAt = (text) => { try { return JSON.parse(text).fetchedAt ?? 0; } catch { return -1; } };
  return texts.map((text) => ({ text, at: fetchedAt(text) })).sort((a, b) => b.at - a.at)[0] ?? null;
}

const FORMATS = { agy: fromAgy, codex: fromCodex, claude: fromClaude };

/** An agent's models from what it printed: [{ id, label, efforts }], or null when there are none to read. */
export function parseModels(format, text) {
  try {
    const models = FORMATS[format](String(text)).map(({ efforts, ...m }) => {
      const usable = known(efforts);
      return usable.length ? { ...m, efforts: usable } : m;
    });
    return models.length ? models : null;
  } catch {
    return null;
  }
}

/** Sizes by the names providers use, for models the catalog doesn't know. */
const TIER_NAMES = [
  ["big", /\b(opus|fable|astra|neon|carbon|argon)\b/i],
  ["mid", /\b(sonnet|sol|terra)\b/i],
  ["small", /\b(haiku|luna|helium|hydrogen|flash|mini)\b/i],
];
const tierOf = (id) => TIER_NAMES.find(([, names]) => names.test(id))?.[0] ?? null;

/**
 * The catalog with each agent's own list (`models.json`: { agents: { <id>: { at, models } } }) in place
 * of its built-in models. The catalog still gives a known model its tier and what it replaces, and
 * an agent's `tiers` ({ <model id>: tier }) sets any model's. One whose tier is anyone's guess is
 * "mid" and `unsized`. An agent with `list: null` keeps the catalog's models.
 */
export function withModels(catalog, saved) {
  return { ...catalog, agents: catalog.agents.map((agent) => {
    const listed = saved?.agents?.[agent.id]?.models;
    if (!agent.list || !Array.isArray(listed)) return agent;
    const models = listed.filter((m) => m?.id && m.label).map((m) => {
      const own = agent.models.find((k) => k.id === m.id);
      const tier = agent.tiers?.[m.id] ?? own?.tier ?? tierOf(m.id);
      return { ...m, tier: tier ?? "mid", ...(tier ? {} : { unsized: true }), ...(own?.replaces ? { replaces: own.replaces } : {}) };
    });
    return models.length ? { ...agent, models, listed: true } : agent;
  }) };
}

/**
 * `models.json` after asking: `answers` is [{ id, models, at }], models null for no readable list,
 * which keeps the last one and notes since when. Returns { saved, unsized }: unsized are the models
 * with no known size not mentioned before, [{ agent, models }]. `catalog` is the one before
 * withModels.
 */
export function noteAnswers(catalog, saved, answers, now) {
  const agents = { ...saved?.agents };
  for (const { id, models, at } of answers) {
    const { failingSince, ...last } = agents[id] ?? {};
    agents[id] = models ? { ...last, at: at ?? now, models } : { ...last, failingSince: failingSince ?? now };
  }
  const unsized = [];
  for (const agent of withModels(catalog, { agents }).agents) {
    const noted = agents[agent.id]?.noted ?? [];
    const models = agent.listed ? agent.models.filter((m) => m.unsized && !noted.includes(m.id)) : [];
    if (!models.length) continue;
    agents[agent.id] = { ...agents[agent.id], noted: [...noted, ...models.map((m) => m.id)] };
    unsized.push({ agent, models });
  }
  return { saved: { version: 1, agents }, unsized };
}

/** The agents among `asked` whose model list has stopped updating: [{ id, message }]. */
export function staleLists(asked, saved, now) {
  return asked.flatMap(({ id, name }) => {
    const { at, failingSince } = saved?.agents?.[id] ?? {};
    const failing = failingSince && now - failingSince >= LIST_FAILING_MS;
    if (!failing && !(at && now - at >= LIST_OLD_MS)) return [];
    return [{ id, message: at ? `${name}'s model list hasn't updated since ${day(at)}` : `${name}'s model list can't be read` }];
  });
}
