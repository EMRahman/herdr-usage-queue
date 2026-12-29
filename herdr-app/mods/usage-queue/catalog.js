// The coding agents the queue can route to: how to start each, its models and efforts, and
// which pool each model draws on. `catalog.json` in the data folder overrides any agent by id.
// `list` is how to ask an agent for its models (see models.js), which then replace the ones here.

import { EFFORTS } from "./models.js";

/** Tiers, most capable first. Only "big" models run estimates. */
export const TIERS = ["big", "mid", "small"];
export const PERMISSION_PROFILES = {
  default: { label: "Agent default", description: "Use this agent's configured permissions." },
  plan: { label: "Plan", description: "Inspect the project and produce a plan without editing it." },
  edit: { label: "Edit", description: "Allow edits in the job's worktree with the agent's usual tool checks." },
};

export const DEFAULT_CATALOG = {
  agents: [
    {
      id: "claude", name: "Claude", run: ["claude"], pool: "claude",
      // No command lists them; Claude Code keeps its picker's models in a cache file.
      list: { format: "claude" },
      efforts: ["low", "medium", "high", "xhigh", "max"],
      models: [
        { id: "opus", label: "Opus", tier: "big" },
        { id: "sonnet", label: "Sonnet", tier: "mid" },
        { id: "haiku", label: "Haiku", tier: "small" },
      ],
      // {model} and {effort} are filled in; an empty list leaves the agent's default.
      flags: { model: ["--model", "{model}"], effort: ["--effort", "{effort}"] },
      permissions: { plan: ["--permission-mode", "plan"], edit: ["--permission-mode", "acceptEdits"] },
      estimate: ["claude", "-p", "--model", "{model}", "--effort", "{effort}", "--permission-mode", "plan",
        "--output-format", "json", "{prompt}"],
    },
    {
      id: "codex", name: "Codex", run: ["codex", "--no-daemon"], pool: "codex",
      list: { format: "codex", command: ["codex", "debug", "models"] },
      efforts: ["low", "medium", "high", "xhigh", "max"],
      models: [
        { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", tier: "big" },
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "mid" },
        { id: "gpt-6-luna", label: "GPT-6 Luna", tier: "small" },
      ],
      flags: { model: ["--model", "{model}"], effort: ["-c", "model_reasoning_effort=\"{effort}\""] },
      permissions: {
        plan: ["--sandbox", "read-only", "--ask-for-approval", "never"],
        edit: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
      },
      estimate: ["codex", "exec", "--model", "{model}", "-c", "model_reasoning_effort=\"{effort}\"",
        "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "{prompt}"],
    },
    {
      id: "agy", name: "Antigravity", run: ["agy"],
      // No fixed pool: each model draws on the Antigravity group that lists it.
      poolPrefix: "antigravity/",
      list: { format: "agy", command: ["agy", "models"] },
      efforts: ["low", "medium", "high"],
      models: [
        { id: "gemini-4-neon", label: "Gemini Neon", tier: "big" },
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", tier: "big" },
        { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tier: "mid" },
        // `replaces`: retired ids whose saved allocations now run on this model.
        { id: "gemini-helium", label: "Gemini Helium", tier: "small", replaces: ["gemini-3.8-flash"] },
      ],
      flags: { model: ["--model", "{model}-{effort}"], effort: [] },
      permissions: { plan: ["--mode", "plan"], edit: ["--mode", "accept-edits"] },
      // agy rejects a prompt given as a plain argument, so its first message goes in a flag.
      prompt: ["--prompt-interactive={prompt}"],
      // agy takes the prompt as the flag's own value, attached with "=".
      estimate: ["agy", "--model", "{model}-{effort}", "--mode", "plan", "--output-format", "json", "--print={prompt}"],
    },
  ],
};

/** The default catalog with overrides merged in by agent id (an override replaces whole fields). */
export function mergeCatalog(override) {
  const agents = DEFAULT_CATALOG.agents.map((a) => ({ ...a }));
  for (const o of override?.agents ?? []) {
    if (!o?.id) continue;
    const i = agents.findIndex((a) => a.id === o.id);
    if (i === -1) agents.push(o);
    else agents[i] = { ...agents[i], ...o };
  }
  return { agents };
}

export const agentOf = (catalog, id) => catalog.agents.find((a) => a.id === id) ?? null;
/** An agent's model by id, or the one that replaced it. */
export const modelOf = (agent, id) => agent?.models.find((m) => m.id === id)
  ?? agent?.models.find((m) => m.replaces?.includes(id)) ?? null;

/** The efforts a model takes: its own, else its agent's. */
export const effortsOf = (agent, modelId) => modelOf(agent, modelId)?.efforts ?? agent?.efforts ?? [];

/** `effort` if the model takes it, else the nearest below that it does, else its lowest. */
export function fitEffort(agent, modelId, effort) {
  const efforts = effortsOf(agent, modelId);
  if (efforts.includes(effort)) return effort;
  return efforts.filter((e) => EFFORTS.indexOf(e) < EFFORTS.indexOf(effort)).at(-1) ?? efforts[0];
}

/** A model name without its version numbers: "Gemini 4 Neon" → "gemini neon". */
const unversioned = (name) => name.toLowerCase().split(/\s+/).filter((word) => !/^\d+(\.\d+)*$/.test(word)).join(" ");

/** The pool a model draws on, or null when no reading has it. A name listed exactly wins;
 *  otherwise version numbers are ignored, as long as only one pool then lists the model. */
export function poolFor(agent, modelId, pools) {
  if (!agent) return null;
  if (agent.pool) return pools.find((p) => p.id === agent.pool) ?? null;
  const model = modelOf(agent, modelId);
  const label = (model?.label ?? modelId ?? "").toLowerCase();
  const own = poolsOfAgent(agent, pools);
  const listing = (same) => own.filter((p) => (p.models ?? []).some((m) => same(m)));
  const exact = listing((m) => m.toLowerCase() === label);
  if (exact.length) return exact[0];
  const loose = listing((m) => unversioned(m) === unversioned(label));
  return loose.length === 1 ? loose[0] : null;
}

/** Every pool an agent can draw on. */
export function poolsOfAgent(agent, pools) {
  if (agent.pool) return pools.filter((p) => p.id === agent.pool);
  return pools.filter((p) => p.id.startsWith(agent.poolPrefix ?? "\0"));
}

const fill = (parts, vars) => parts.map((part) => part.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ""));

export function supportsPermissions(agent, profile = "default") {
  const args = agent?.permissions?.[profile];
  return Boolean(agent && (profile === "default" ||
    (Object.hasOwn(PERMISSION_PROFILES, profile) && Array.isArray(args) && args.every((arg) => typeof arg === "string"))));
}

/** The argv that starts an agent interactively with this model, effort and permission profile. */
export function launchArgv(agent, model, effort, permissions = "default") {
  if (!supportsPermissions(agent, permissions)) {
    throw new Error(`${agent?.name ?? "This agent"} does not support the ${permissions} permission profile.`);
  }
  const vars = { model: modelOf(agent, model)?.id ?? model, effort };
  return [
    ...agent.run,
    ...(model ? fill(agent.flags?.model ?? [], vars) : []),
    ...(effort ? fill(agent.flags?.effort ?? [], vars) : []),
    ...(permissions === "default" ? [] : agent.permissions[permissions]),
  ];
}

/**
 * What `space.new` gets to start an agent with its first message. Herdr adds `task` to the argv
 * as a plain argument; an agent with a `prompt` field takes it in that flag instead.
 */
export function startArgs(agent, argv, task) {
  if (!task || !agent?.prompt) return { argv, task };
  return { argv: [...argv, ...fill(agent.prompt, { prompt: task })] };
}

/** The argv for a one-shot, read-only estimate run. */
export function estimateArgv(agent, model, effort, prompt) {
  return fill(agent.estimate, { model, effort, prompt });
}

/** The big models that could run an estimate. */
export const estimators = (catalog) => catalog.agents.flatMap((agent) =>
  agent.estimate ? agent.models.filter((m) => m.tier === "big").map((m) => ({ agent, model: m })) : []);

/** The effort an estimator runs at: high, or the model's highest without it. */
export function estimatorEffort(agent, modelId) {
  const efforts = effortsOf(agent, modelId);
  return efforts.includes("high") ? "high" : efforts.at(-1);
}
