#!/usr/bin/env bun
// Usage Queue from the command line, for you or a coding agent. Not part of the mod's view: Herdr
// starts main.js; install.ts copies this file beside it so it can reuse the pure modules.
//
//   bun cli.js add --prompt "…" [--title …] [--repo .] [--after <id>] …   queue a job
//   bun cli.js status [--json]   (or summary)                              the queue at a glance
//   bun cli.js list [--all] [--json]                                       jobs, where they are, when, and model/effort
//   bun cli.js status <id> [--json]                                        one job, with its history
//   bun cli.js validate [<id or file>…] [--json]                           check job files
//
// It writes only new job files (atomically, so the mod's folder watcher never sees half a file)
// and reads state.json and history/. Allocating and launching stay with you, in the queue.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { agentOf, DEFAULT_CATALOG, effortsOf, mergeCatalog, modelOf, PERMISSION_PROFILES, supportsPermissions } from "./catalog.js";
import { withModels } from "./models.js";
import { agentLights, allocationFor, blockedBy, finishedAt, isFinished, jobId, pinnedRoute, readJob, waitFor } from "./queue.js";
import { problemsOf } from "./problems.js";
import { judgeAll, LIGHT_WORD, minHeadroomOf, poolsFromReport, reserveOf } from "./rule.js";
import { ago, duration } from "./time.js";

// --- Pure: checking a job file, and saying where a job is ---

/** The fields the mod reads. */
export const KNOWN_FIELDS = new Set(["about", "title", "prompt", "where", "repo", "agents", "model", "effort",
  "priority", "launch", "pr", "base", "permissions", "after", "allocate"]);
/** In DESIGN.md but not built: the mod ignores them. */
export const NOT_YET = new Set(["repeat", "deadline", "maxMinutes"]);
const PR_MODES = ["off", "review", "merge"];

/**
 * A job file checked the way the mod reads it, plus what the mod would silently ignore or get
 * stuck on. `jobs` are the other jobs (readJob output), `state` is state.json.
 * Returns { job, errors, warnings }: errors mean the job can't be read, can't run, or waits forever.
 */
export function checkJob(id, text, { jobs = [], state = { jobs: {} }, catalog = mergeCatalog(null), repoExists = null } = {}) {
  const errors = [], warnings = [];
  const { job, error } = readJob(id, text);
  if (error) return { job: null, errors: [error], warnings };
  const raw = job.raw;

  for (const key of Object.keys(raw)) {
    if (NOT_YET.has(key)) warnings.push(`"${key}" isn't built yet; the queue ignores it.`);
    else if (!KNOWN_FIELDS.has(key)) warnings.push(`"${key}" isn't a job field; the queue ignores it.`);
  }
  if (raw.where && typeof raw.where === "object" && !raw.where.worktree) {
    warnings.push(`Only "where": { "worktree": … } is built; ${Object.keys(raw.where).join(", ")} is ignored.`);
  }
  if (repoExists && !repoExists(job.repo)) errors.push(`The repository ${job.repo} isn't a git checkout on this machine.`);

  for (const agentId of job.agents) {
    if (agentId.includes(":")) errors.push(`"${agentId}": pinning a pool (account) isn't built yet; use the agent id ("${agentId.split(":")[0]}").`);
    else if (!agentOf(catalog, agentId)) errors.push(`Unknown agent "${agentId}". Known: ${catalog.agents.map((a) => a.id).join(", ")}.`);
  }
  for (const [agentId, model] of Object.entries(job.model)) {
    const agent = agentOf(catalog, agentId);
    if (!job.agents.includes(agentId)) warnings.push(`"model" names ${agentId}, which isn't in "agents".`);
    else if (agent && !modelOf(agent, model)) errors.push(`${agent.name} has no model "${model}". Known: ${agent.models.map((m) => m.id).join(", ")}.`);
    if (!(agentId in job.effort)) warnings.push(`"model" for ${agentId} has no "effort"; both are needed to prefill the allocation.`);
  }
  for (const [agentId, effort] of Object.entries(job.effort)) {
    const agent = agentOf(catalog, agentId);
    const efforts = effortsOf(agent, job.model[agentId]);
    if (agent && !efforts.includes(effort)) errors.push(`${agent.name} has no effort "${effort}"${job.model[agentId] ? ` for ${job.model[agentId]}` : ""}. Known: ${efforts.join(", ")}.`);
  }
  const unsupported = job.agents.map((a) => agentOf(catalog, a)).filter((a) => a && !supportsPermissions(a, job.permissions));
  if (unsupported.length) {
    const msg = `${unsupported.map((a) => a.name).join(", ")} can't run the ${PERMISSION_PROFILES[job.permissions].label} profile.`;
    (unsupported.length === job.agents.length ? errors : warnings).push(msg);
  }
  if (raw.priority !== undefined && !Number.isInteger(raw.priority)) warnings.push(`"priority" must be a whole number; using 3.`);
  if (raw.launch !== undefined && raw.launch !== "auto" && raw.launch !== "approve") warnings.push(`"launch" is "approve" or "auto"; using "approve".`);
  if (raw.allocate !== undefined && typeof raw.allocate !== "boolean") warnings.push(`"allocate" is true or false; using false.`);
  if (job.allocate && !pinnedRoute(catalog, job)) errors.push("--allocate needs --model and --effort for one of its agents.");
  if (raw.pr !== undefined && !PR_MODES.includes(raw.pr)) warnings.push(`"pr" is ${PR_MODES.join(", ")}; using "off".`);

  if (job.after) {
    const others = jobs.filter((j) => j.id !== id);
    if (job.after === id) warnings.push(`"after" names this job itself; it's ignored.`);
    else if (!others.some((j) => j.id === job.after)) {
      if (state.deleted?.[job.after]) warnings.push(`"after": ${job.after} was deleted, so this job doesn't wait.`);
      else errors.push(`"after": no job named ${job.after}. The job would wait until one turns up.`);
    } else if (waitsOn(job.after, id, [...others, job], state)) {
      errors.push(`"after": ${job.after} waits (directly or further down) for this job: a loop, so neither would launch.`);
    }
  }
  return { job, errors, warnings };
}

/** Whether `from`'s chain of waits reaches `target`. */
function waitsOn(from, target, jobs, state) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const seen = new Set();
  for (let id = from; id && !seen.has(id); ) {
    if (id === target) return true;
    seen.add(id);
    const job = byId.get(id);
    id = job ? waitFor(job, state) : null;
  }
  return false;
}

/** A repo's short name: the repo part of a GitHub PR url when there is one, else the last path
 *  segment of the job's checkout (~/Code/london-game → london-game). */
export function repoNameOf(job, pr = null) {
  const fromUrl = typeof pr?.url === "string" && pr.url.match(/^https?:\/\/[^/]+\/[^/]+\/([^/]+)\/pull\//);
  if (fromUrl) return fromUrl[1];
  return basename(String(job.repo ?? "").replace(/[\\/]+$/, "")) || null;
}

/** "london-game#36" for a launch with a watched PR, else null. */
function prLabel(job, launched) {
  const w = launched?.pr && launched.pr.mode !== "off" ? launched.pr : null;
  return w ? `${repoNameOf(job, launched.pr) ?? ""}#${w.number}` : null;
}

/** The job's launch, if it's for the job as it is now (an edited job's old launch doesn't count). */
function currentLaunch(job, state) {
  const s = state.jobs?.[job.id] ?? {};
  return allocationFor(job, state) && s.launched?.hash === job.hash ? s.launched : null;
}

const hasRoute = (r) => Boolean(r && (r.agent || r.model || r.effort));

/** The job's launched or allocated route ({ agent, model, effort }), or null. */
export function routeOf(job, state) {
  const allocation = allocationFor(job, state);
  const launched = currentLaunch(job, state);
  const route = hasRoute(launched?.route) ? launched.route : hasRoute(allocation?.route) ? allocation.route : null;
  return route ? { agent: route.agent ?? null, model: route.model ?? null, effort: route.effort ?? null } : null;
}

/** Human-readable route ("Claude · Sonnet · medium"), or null when there is none. */
export function routeText(route, catalog = DEFAULT_CATALOG) {
  if (!route) return null;
  const agent = route.agent ? agentOf(catalog, route.agent) : null;
  const model = route.model && Array.isArray(agent?.models) ? modelOf(agent, route.model) : null;
  const parts = [agent?.name ?? route.agent, model?.label ?? route.model, route.effort].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** Where a job is, in the queue's words: { phase, text }. Allowance isn't judged per job here;
 *  the summary shows it per agent. phase: needs-allocation | saved | auto | waiting | working | braked | pr | needs-you | done */
export function statusOf(job, jobs, state) {
  const s = state.jobs?.[job.id] ?? {};
  const allocation = allocationFor(job, state);
  const launched = allocation && s.launched?.hash === job.hash ? s.launched : null;
  if (launched) {
    const w = launched.pr && launched.pr.mode !== "off" ? launched.pr : null;
    const pr = prLabel(job, launched) ?? "";
    if (isFinished(s)) {
      if (launched.markedFinishedAt) return { phase: "done", text: "Finished (marked by you)" };
      return { phase: "done", text: w ? `Merged ${pr}` : "Done: the agent finished" };
    }
    if (launched.stopped) return { phase: "needs-you", text: `Stopped: ${launched.stopped.reason}` };
    if (launched.braked) return { phase: "braked", text: `Braked: ${launched.braked.reason ?? "allowance at the reserve"}` };
    if (w?.phase === "needs-you" || w?.phase === "closed" || w?.phase === "ended") {
      return { phase: "needs-you", text: w.phase === "closed" ? `PR ${pr} closed` : w.phase === "ended" ? "Stopped watching its PR" : `PR ${pr} needs you` };
    }
    if (w?.number) return { phase: "pr", text: w.phase === "approved" ? `PR ${pr} approved: merge it` : `PR ${pr}${w.rounds ? ` · review round ${w.rounds}` : ""}` };
    if (w?.goneNoted) return { phase: "needs-you", text: "Its agent isn't running and it has no PR: look in its space" };
    return { phase: "working", text: "Working" };
  }
  const wait = blockedBy(job, jobs, state);
  if (wait) return { phase: "waiting", text: `Waits for ${wait.job.id}, which ${wait.why}` };
  if (!allocation) return { phase: "needs-allocation", text: "Needs allocation: open it in the queue to size and launch it" };
  if (allocation.auto) return { phase: "auto", text: state.paused ? "Auto, but auto launches are paused" : "Auto: launches when there's allowance" };
  return { phase: "saved", text: "Allocation saved: launch it from the queue" };
}

/**
 * A job's most relevant time: when it finished, else when it launched, else when it was queued.
 * Returns { at, atKind, when }: at is ms (or null if unknown), atKind "finished" | "launched" |
 * "queued", when the words for it ("merged 2h ago", "working for 14m", "queued 3h ago").
 * `phase` is statusOf's: a launched job reads "working for …" only while it's working.
 */
export function timeOf(job, state, now = Date.now(), phase = null) {
  const s = state.jobs?.[job.id] ?? {};
  const launched = currentLaunch(job, state);
  if (launched) {
    const done = finishedAt(s);
    if (done !== null) {
      const merged = !launched.markedFinishedAt && launched.pr && launched.pr.mode !== "off";
      return { at: done, atKind: "finished", when: `${merged ? "merged" : "finished"} ${ago(done, now)}` };
    }
    if (Number.isFinite(launched.at)) {
      return { at: launched.at, atKind: "launched", when: phase === "working" ? `working for ${duration(now - launched.at)}` : `launched ${ago(launched.at, now)}` };
    }
  }
  const at = Number.isFinite(job.createdAt) && job.createdAt > 0 ? job.createdAt : null;
  return { at, atKind: "queued", when: at === null ? "queued" : `queued ${ago(at, now)}` };
}

/** statusOf and timeOf together. */
function withTime(job, jobs, state, now) {
  const st = statusOf(job, jobs, state);
  return { ...st, ...timeOf(job, state, now, st.phase) };
}

/** list's order: jobs that aren't done by priority (then id), then done jobs newest first. */
export function listOrder(a, b) {
  const doneA = a.phase === "done", doneB = b.phase === "done";
  if (doneA !== doneB) return doneA ? 1 : -1;
  if (doneA) return (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.id.localeCompare(b.id);
  return a.priority - b.priority || a.id.localeCompare(b.id);
}

/** list's row for a job. */
function rowOf(job, jobs, state, now) {
  const launched = currentLaunch(job, state);
  const route = routeOf(job, state);
  return { id: job.id, title: job.title, priority: job.priority, after: waitFor(job, state) ?? null, repo: job.repo,
    repoName: repoNameOf(job, launched?.pr),
    agent: route?.agent ?? null, model: route?.model ?? null, effort: route?.effort ?? null,
    ...withTime(job, jobs, state, now),
    problems: problemsOf(state.jobs?.[job.id], isFinished(state.jobs?.[job.id] ?? {})) };
}

const HOUR = 3_600_000;
/** Done jobs older than this are left out of list unless --all. */
export const LIST_DONE_MS = 48 * HOUR;
/** Done jobs newer than this are "done today" in the summary. */
export const RECENT_DONE_MS = 24 * HOUR;

/** Whether a done row finished more than `ms` ago (one with no known time counts as recent). */
const doneBefore = (row, now, ms) => row.phase === "done" && row.at !== null && row.at < now - ms;

/** The summary's order and words for each phase that isn't done: most urgent first. */
export const URGENCY = ["needs-you", "braked", "working", "pr", "waiting", "auto", "saved", "needs-allocation"];
const PHASE_WORDS = { "needs-you": "needs you", braked: "braked", working: "working", pr: "in PR", waiting: "waiting",
  auto: "on Auto", saved: "saved", "needs-allocation": "to allocate" };

/** What to do about a needs-you job, and its PR url when known: { next, prUrl }. */
export function nextStep(job, state) {
  const launched = currentLaunch(job, state);
  const pr = launched?.pr?.mode && launched.pr.mode !== "off" ? launched.pr : null;
  const prUrl = typeof pr?.url === "string" ? pr.url : null;
  if (launched?.stopped) {
    const gone = launched.stopped.reason === "worktree missing";
    return { next: gone ? "Its worktree is gone: re-add the job, or mark it finished in the queue" : "Look at why it stopped (see status <id>)", prUrl };
  }
  if (pr?.phase === "needs-you") return { next: "Review the PR", prUrl };
  if (pr?.phase === "closed") return { next: "Its PR was closed: reopen it, or mark the job finished in the queue", prUrl };
  if (pr?.phase === "ended") return { next: "The queue stopped watching its PR: check it", prUrl };
  if (pr?.goneNoted) return { next: `Look in its space${launched.folder ? ` (${tilde(launched.folder)})` : ""}`, prUrl };
  return { next: null, prUrl };
}

/**
 * The queue at a glance: { counts: {phase: n}, active: [rows], doneRecently: [rows], hiddenDone }.
 * active: jobs that aren't done, most urgent first (URGENCY, then priority, then id); needs-you
 * rows carry `next` and `prUrl`. doneRecently: done in the last RECENT_DONE_MS, newest first.
 * counts.done counts those; hiddenDone counts the older done jobs left out.
 */
export function summarize(jobs, state, now = Date.now()) {
  const rows = jobs.map((job) => {
    const row = rowOf(job, jobs, state, now);
    if (row.phase === "needs-you") Object.assign(row, nextStep(job, state));
    if (row.phase === "done") row.pr = prLabel(job, currentLaunch(job, state));
    return row;
  });
  const rank = (r) => URGENCY.indexOf(r.phase);
  const active = rows.filter((r) => r.phase !== "done")
    .sort((a, b) => rank(a) - rank(b) || a.priority - b.priority || a.id.localeCompare(b.id));
  const done = rows.filter((r) => r.phase === "done").sort(listOrder);
  const doneRecently = done.filter((r) => !doneBefore(r, now, RECENT_DONE_MS));
  const counts = {};
  for (const r of active) counts[r.phase] = (counts[r.phase] ?? 0) + 1;
  if (doneRecently.length) counts.done = doneRecently.length;
  return { counts, active, doneRecently, hiddenDone: done.length - doneRecently.length };
}

/** "Fix the flaky auth test in the login…": at most n characters. */
export const shorten = (text, n = 50) => (text.length <= n ? text : text.slice(0, n - 1).trimEnd() + "…");

// --- Pure: allowance, as the sidebar's lights judge it ---

/** How old a reading may be when its provider has no ttl, before the CLI calls it unknown. */
export const MAX_READING_AGE_MS = HOUR;

/**
 * Allowance from Usage Monitor's bridge report, one entry per coding agent, as the sidebar's
 * lights (agentLights over judgeAll, with the reserve from Settings). Returns
 * { allowance: [{ agent, name, light, word, pool, left, window, resetsAt, reserve, reason, readAt, stale }] | null,
 *   allowanceError }: allowance is null (and allowanceError says why) when nothing can be judged.
 * left/window/resetsAt/reserve describe the agent's best pool's tightest window: the one nearest
 * its reserve, where the queue brakes.
 */
export function allowanceOf(report, catalog, state, now = Date.now()) {
  const pools = poolsFromReport(report);
  if (!pools.length) return { allowance: null, allowanceError: "Usage Monitor has no readings yet" };
  const reserve = reserveOf(state);
  const judged = judgeAll(pools, now, reserve, minHeadroomOf(state));
  const lights = agentLights(catalog, pools, judged);
  if (!lights.length) return { allowance: null, allowanceError: "Usage Monitor has no reading for a coding agent" };
  const reserveFor = (w) => reserve[w.kind] ?? reserve.other;
  const allowance = lights.map(({ agent, pools: own, judgement: j }) => {
    const pool = own.find((p) => p.id === j.id) ?? own[0];
    const tight = [...(pool.windows ?? [])].sort((a, b) => (a.leftPct - reserveFor(a)) - (b.leftPct - reserveFor(b)))[0] ?? null;
    const age = j.readAt === null ? null : now - j.readAt;
    const stale = j.reading === "stale" || j.reading === "missing" || (!pool.ttl && age !== null && age > MAX_READING_AGE_MS);
    return {
      agent: agent.id, name: agent.name, light: stale ? null : j.light, word: stale ? null : LIGHT_WORD[j.light], pool: pool.id,
      left: tight ? Math.round(tight.leftPct) : null, window: tight?.label ?? null, resetsAt: tight?.resetsAt ?? null,
      reserve: tight ? reserveFor(tight) : null, reason: j.reason, readAt: j.readAt, stale,
    };
  });
  if (allowance.every((a) => a.stale)) {
    const newest = Math.max(...allowance.map((a) => a.readAt ?? -Infinity));
    return { allowance: null, allowanceError: Number.isFinite(newest) ? `Usage Monitor's reading is ${duration(now - newest)} old` : "Usage Monitor's reading has no time" };
  }
  return { allowance, allowanceError: null };
}

/** allowanceOf's result as short lines: one per agent, then whether auto launches are paused. */
export function allowanceLines({ allowance, allowanceError }, paused = false, now = Date.now()) {
  const lines = allowance
    ? allowance.map((a) => {
      if (a.stale) return `${a.name}: unknown (${a.readAt === null ? "reading has no time" : `reading is ${duration(now - a.readAt)} old`})`;
      const resets = a.resetsAt && a.resetsAt > now ? `, resets in ${duration(a.resetsAt - now)}` : "";
      const left = a.left === null ? "" : ` · ${a.left}% left of ${a.window}${resets} · brake at ${a.reserve}%`;
      return `${a.name}: ${a.light} (${a.word})${left}`;
    })
    : [`Allowance: unknown (${allowanceError})`];
  if (paused) lines.push("Auto launches are paused");
  return lines;
}

/** summarize's result as short lines for a narrow screen. `allowance` is allowanceLines' lines,
 *  shown after the counts. */
export function summaryLines({ counts, active, doneRecently, hiddenDone }, now = Date.now(), allowance = []) {
  const lines = [];
  const doneToday = counts.done ? `${counts.done} done today` : null;
  const busy = URGENCY.filter((p) => counts[p]).map((p) => `${counts[p]} ${PHASE_WORDS[p]}`);
  lines.push(busy.length ? [...busy, doneToday].filter(Boolean).join(" · ") : ["Nothing queued or running", doneToday].filter(Boolean).join(" · "));
  lines.push(...allowance);
  for (const r of active) {
    lines.push(`- ${shorten(r.title)}: ${r.text} · ${r.when}${r.problems?.length ? ` ⚠ ${r.problems.length} unresolved warning${r.problems.length === 1 ? "" : "s"}` : ""}`);
    if (r.next) lines.push(`  → ${r.next}${r.prUrl ? ` ${r.prUrl}` : ""}`);
  }
  if (doneRecently.length) {
    const named = doneRecently.slice(0, 3).map((r) => `${shorten(r.title, 40)} (${[r.pr, r.at === null ? null : ago(r.at, now)].filter(Boolean).join(", ")})`);
    const more = doneRecently.length - named.length;
    lines.push(`Done today: ${named.join(", ")}${more ? `, and ${more} more` : ""}`);
  }
  if (hiddenDone) lines.push(`${hiddenDone} done earlier: list --all shows everything`);
  return lines;
}

// --- Files ---

/** The Herdr app's home: $HERDR_APP_HOME, else the one this file is installed in, else ~/.config/herdr-app. */
export function appHome(env = process.env, here = import.meta.dir) {
  if (env.HERDR_APP_HOME) return resolve(env.HERDR_APP_HOME);
  const installed = resolve(here, "..", "..");
  if (basename(dirname(here)) === "mods" && existsSync(join(installed, "layouts"))) return installed;
  return join(homedir(), ".config", "herdr-app");
}

const expandHome = (p) => (p === "~" || p?.startsWith("~/") ? homedir() + p.slice(1) : p);
const tilde = (p) => (p.startsWith(homedir() + "/") ? "~" + p.slice(homedir().length) : p);
const readJSON = (path, fallback) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } };

function loadAll(base) {
  const state = readJSON(join(base, "state.json"), { jobs: {} });
  if (!state.jobs) state.jobs = {};
  const catalog = withModels(mergeCatalog(readJSON(join(base, "catalog.json"), null)), readJSON(join(base, "models.json"), null));
  const dir = join(base, "jobs");
  const files = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")).sort() : [];
  const jobs = [], problems = [], texts = new Map();
  for (const name of files) {
    const id = name.slice(0, -5);
    const text = readFileSync(join(dir, name), "utf8");
    texts.set(id, text);
    const { job, error } = readJob(id, text);
    if (error) { problems.push({ id, error }); continue; }
    job.hash = hashText(text);
    // The queue records createdAt when it first sees a job; until then, the file's time stands in.
    job.createdAt = state.jobs[id]?.createdAt ?? statSync(join(dir, name)).mtimeMs;
    jobs.push(job);
  }
  return { state, catalog, jobs, problems, texts, dir };
}

// Same as store.js's hashText (which imports Herdr, so it can't be used here).
function hashText(text) {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(text);
  return hasher.digest("hex").slice(0, 16);
}

/** The main checkout of the git repo at `path` (not a worktree of it, which the queue may remove), or null. */
function mainCheckout(path) {
  const r = Bun.spawnSync(["git", "-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], { stdout: "pipe", stderr: "ignore" });
  if (r.exitCode !== 0) return null;
  const common = r.stdout.toString().trim();
  if (basename(common) === ".git") return dirname(common);
  const top = Bun.spawnSync(["git", "-C", path, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "ignore" });
  return top.exitCode === 0 ? top.stdout.toString().trim() : null;
}
const isRepo = (repo) => existsSync(expandHome(repo)) && mainCheckout(expandHome(repo)) !== null;

function history(base, id, days = 14) {
  const dir = join(base, "history");
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort().slice(-days);
  const events = [];
  for (const f of files) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line) continue;
      try { const e = JSON.parse(line); if (e.job === id) events.push(e); } catch {}
    }
  }
  return events;
}

/**
 * Usage Monitor's cached report: { report } or { error }. Runs its bridge with --cached (never a
 * fresh reading: that's Herdr's job) using the bun in its config.json, else this one, and gives up
 * after `timeoutMs`. The equivalent of store.js's readReport, which imports Herdr.
 */
export function readCachedReport(home, timeoutMs = 5_000) {
  const bridge = join(home, "mods", "usage-monitor", "bridge.js");
  if (!existsSync(bridge)) return { error: "Usage Monitor isn't installed" };
  const configured = readJSON(join(home, "mods", "usage-monitor", "config.json"), {})?.bun;
  const candidates = [...new Set([configured ? expandHome(configured) : null, process.execPath, "bun"].filter(Boolean))];
  for (const bun of candidates) {
    let r;
    try {
      r = Bun.spawnSync([bun, bridge, "--cached"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs });
    } catch { continue; } // no such bun: try the next
    if (r.exitedDueToTimeout || r.signalCode) return { error: "Usage Monitor's bridge didn't answer in time" };
    if (r.exitCode !== 0) return { error: `Usage Monitor's bridge failed${lastLine(r.stderr) ? `: ${lastLine(r.stderr)}` : ""}` };
    try {
      const report = JSON.parse(r.stdout.toString()).report;
      return report ? { report } : { error: "Usage Monitor has no readings yet" };
    } catch { return { error: "Usage Monitor's bridge gave something unreadable" }; }
  }
  return { error: "couldn't find Bun to run Usage Monitor's bridge" };
}
const lastLine = (buf) => String(buf ?? "").trim().split("\n").at(-1)?.slice(0, 120) ?? "";

// --- Commands ---

const HELP = `Usage Queue: queue coding-agent jobs to run when there's allowance.

  add       Queue a job. It appears in the queue as "Needs allocation"; you launch it there.
            --prompt <text> | --prompt-file <path> | --prompt -   (stdin)     required
            --title <text>        short title (default: the prompt's first line)
            --repo <path>         git repo (default: the one you're in; its main checkout)
            --agents claude,codex agents that may do it, or "all" (default: claude)
            --model claude=sonnet --effort claude=medium   prefill the allocation (repeatable)
            --priority <1..>      1 = highest (default 3)
            --permissions default|plan|edit
            --pr off|review|merge open a PR and address feedback from trusted reviewers
                                  merge also merges on trusted approval or your own 👍
            --base remote|local|<branch>   what it starts from (default remote)
            --after <id>          wait for that job to finish first
            --auto                turn on Auto when you save the allocation
            --allocate            save the allocation too (needs --model and --effort), if
                                  the "Let agents allocate jobs" setting is on
            --id <id>             file name (default: from the title, plus the time)
            --dry-run             check and print the file without writing it
  status    With no id (or: summary): the queue at a glance. Counts by phase,
            allowance per agent (the sidebar's light, the window nearest its
            reserve, where it brakes; from Usage Monitor's cached reading), whether
            auto launches are paused, each job that isn't done (most urgent first,
            with what to do when it needs you), and what finished in the last 24 hours.
  status    <id>: one job, its allocation, launch, PR and recent history, with times,
            its unresolved warnings, its last warning/error and the path of its log.
            Jobs with an unresolved warning are marked ⚠ in the summary; --json rows
            carry problems: [{ code, message, since, count }].
  list      Every job, where it is, when, and its agent, model and effort (when
            allocated): unfinished jobs first (by priority), then finished ones,
            newest first. Jobs finished more than 2 days ago are left out unless --all.
  validate  [<id or file>…]: check job files (default: all). Exits 1 on errors.

  --json on any command prints JSON. Jobs live in <app home>/usage-queue/jobs/
  (app home: $HERDR_APP_HOME, else ~/.config/herdr-app).`;

class UsageError extends Error {}

function pairs(list, flag) {
  const out = {};
  for (const item of list ?? []) {
    const [k, v] = item.split("=");
    if (!k || !v) throw new UsageError(`--${flag} takes agent=value, like claude=sonnet.`);
    out[k.trim()] = v.trim();
  }
  return out;
}

function readPrompt(v) {
  if (v.prompt === "-" || v["prompt-file"] === "-") return readFileSync(0, "utf8");
  if (v["prompt-file"]) return readFileSync(resolve(expandHome(v["prompt-file"])), "utf8");
  return v.prompt ?? "";
}

/** The job file's object from add's options. */
export function jobFromOptions(v, prompt, repo, catalog = null) {
  let agents;
  if (v.agents === "all") {
    agents = (catalog?.agents ?? DEFAULT_CATALOG.agents).map((a) => a.id);
  } else {
    agents = (v.agents ?? "claude").split(",").map((a) => a.trim()).filter(Boolean);
  }
  const model = pairs(v.model, "model"), effort = pairs(v.effort, "effort");
  const raw = { about: v.title?.trim() || undefined, prompt: prompt.trim(), where: { worktree: { repo } }, agents };
  if (Object.keys(model).length) raw.model = model;
  if (Object.keys(effort).length) raw.effort = effort;
  raw.priority = v.priority === undefined ? 3 : Number(v.priority);
  raw.launch = v.auto ? "auto" : "approve";
  raw.pr = v.pr ?? "off";
  if (v.permissions && v.permissions !== "default") raw.permissions = v.permissions;
  if (v.base && v.base !== "remote") raw.base = v.base;
  if (v.after) raw.after = v.after;
  if (v.allocate) raw.allocate = true;
  return JSON.parse(JSON.stringify(raw));
}

function add(v, base, out) {
  const prompt = readPrompt(v);
  if (!prompt.trim()) throw new UsageError("add needs a prompt: --prompt, --prompt-file or --prompt - (stdin).");
  const repoArg = resolve(expandHome(v.repo ?? "."));
  const repo = mainCheckout(repoArg);
  if (!repo) throw new UsageError(`${repoArg} isn't in a git repository. Pass --repo <path>.`);
  const { state, catalog, jobs, dir } = loadAll(base);
  const raw = jobFromOptions(v, prompt, tilde(repo), catalog);
  const title = raw.about ?? prompt.trim().split("\n")[0].slice(0, 120);
  const id = v.id ?? jobId(title);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new UsageError(`--id may use letters, digits, ".", "_" and "-".`);
  const text = JSON.stringify(raw, null, 2) + "\n";
  const { errors, warnings } = checkJob(id, text, { jobs, state, catalog });
  if (existsSync(join(dir, `${id}.json`))) errors.push(`There's already a job named ${id}.`);
  const file = join(dir, `${id}.json`);
  if (!errors.length && !v["dry-run"]) {
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${id}.json.tmp`);
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  }
  const written = !errors.length && !v["dry-run"];
  const allocated = written && raw.allocate === true && Boolean(state.agentAllocate);
  if (v.json) out(JSON.stringify({ id, file, written, allocated, errors, warnings, job: raw }, null, 2));
  else {
    for (const w of warnings) out(`warning: ${w}`);
    for (const e of errors) out(`error: ${e}`);
    if (v["dry-run"]) out(text.trimEnd());
    if (written) out(`Queued ${id}\n  ${tilde(file)}\n  ${addedText(raw, state)}`);
  }
  return errors.length ? 1 : 0;
}

/** What happens next to a job just added, in the queue's words. */
export function addedText(raw, state) {
  const after = raw.after ? `, after ${raw.after}` : "";
  if (raw.allocate && state.agentAllocate) {
    return raw.launch === "auto"
      ? `Usage Queue allocates it as its file says ("Let agents allocate jobs" is on), so it shows as Auto${after} and launches when there's allowance. It can still be changed or cancelled there.`
      : `Usage Queue allocates it as its file says ("Let agents allocate jobs" is on), so it shows as Saved${after}: launch it there.`;
  }
  const off = raw.allocate ? ` --allocate was ignored: "Let agents allocate jobs" is off in Usage Queue's Settings.` : "";
  return `It shows in Usage Queue as "Needs allocation"${after}. Size and launch it there${raw.launch === "auto" ? " (Auto turns on when you save the allocation)" : ""}.${off}`;
}

function list(v, base, out, now) {
  const { state, catalog, jobs, problems } = loadAll(base);
  const all = jobs.map((job) => rowOf(job, jobs, state, now)).sort(listOrder);
  const rows = v.all ? all : all.filter((r) => !doneBefore(r, now, LIST_DONE_MS));
  const hiddenDone = all.length - rows.length;
  if (v.json) { out(JSON.stringify({ jobs: rows, problems, hiddenDone }, null, 2)); return 0; }
  if (!all.length && !problems.length) out("No jobs. Add one with: add --prompt \"…\"");
  for (const r of rows) {
    const route = routeText(r, catalog);
    out(`${r.id}\n  ${r.title}\n  ${r.text} · ${r.when}${route ? ` · ${route}` : ""}`);
  }
  for (const p of problems) out(`${p.id}\n  can't be read: ${p.error}`);
  if (hiddenDone) out(`${hiddenDone} done more than 2 days ago not shown: list --all shows them.`);
  return 0;
}

function summary(v, base, out, now, readReport) {
  const { state, catalog, jobs, problems } = loadAll(base);
  const result = summarize(jobs, state, now);
  let allowance;
  try {
    const { report, error } = readReport(dirname(base));
    allowance = error ? { allowance: null, allowanceError: error } : allowanceOf(report, catalog, state, now);
  } catch (e) {
    allowance = { allowance: null, allowanceError: `couldn't read it (${e?.message ?? e})` };
  }
  const paused = Boolean(state.paused);
  if (v.json) {
    const json = { ...result, problems, allowance: allowance.allowance, paused };
    if (allowance.allowanceError) json.allowanceError = allowance.allowanceError;
    out(JSON.stringify(json, null, 2));
    return 0;
  }
  for (const line of summaryLines(result, now, allowanceLines(allowance, paused, now))) out(line);
  if (problems.length) out(`${problems.length} job file${problems.length === 1 ? "" : "s"} can't be read: run validate`);
  return 0;
}

function status(v, ids, base, out, now, readReport) {
  if (!ids.length) return summary(v, base, out, now, readReport);
  if (ids.length !== 1) throw new UsageError("status takes one job id (see list), or none for a summary.");
  const id = ids[0].replace(/\.json$/, "");
  const { state, jobs, problems } = loadAll(base);
  const job = jobs.find((j) => j.id === id);
  if (!job) {
    const problem = problems.find((p) => p.id === id);
    const why = problem ? `can't be read: ${problem.error}` : state.deleted?.[id] ? "was deleted" : "doesn't exist";
    if (v.json) out(JSON.stringify({ id, error: why }, null, 2)); else out(`${id} ${why}.`);
    return 1;
  }
  const s = state.jobs[id] ?? {};
  const allocation = allocationFor(job, state);
  const launched = allocation && s.launched?.hash === job.hash ? s.launched : null;
  const all = history(base, id);
  const events = all.slice(-10);
  const jobProblems = problemsOf(s, isFinished(s));
  const lastProblem = [...all].reverse().find((e) => e.type === "warning" || e.type === "error" || e.type === "stopped") ?? null;
  const logFile = join(base, "logs", `${id}.log`);
  const log = existsSync(logFile) ? logFile : null;
  const result = {
    id, title: job.title, repo: job.repo, repoName: repoNameOf(job, launched?.pr), agents: job.agents, priority: job.priority, after: waitFor(job, state) ?? null,
    ...withTime(job, jobs, state, now),
    allocation: allocation ? { ...allocation.route, auto: Boolean(allocation.auto), pr: allocation.pr ?? job.pr } : null,
    launched: launched ? { at: launched.at, branch: launched.branch, folder: launched.folder, pr: launched.pr ?? null } : null,
    problems: jobProblems,
    lastProblem: lastProblem && { ...lastProblem, count: jobProblems.find((p) => p.code === lastProblem.code)?.count ?? lastProblem.count ?? null },
    log,
    history: events,
  };
  if (v.json) { out(JSON.stringify(result, null, 2)); return 0; }
  const date = (ms) => new Date(ms).toLocaleString();
  out(`${job.title}  (${id})\n  ${result.text} · ${result.when}`);
  out(`  repo ${job.repo} · ${job.agents.join(", ")} · priority ${job.priority}${result.after ? ` · after ${result.after}` : ""}`);
  if (result.allocation) out(`  allocation: ${result.allocation.agent} · ${result.allocation.model} · ${result.allocation.effort}${result.allocation.auto ? " · Auto" : ""}`);
  if (result.atKind === "queued" && result.at !== null) out(`  queued ${ago(result.at, now)} (${date(result.at)})`);
  if (launched) out(`  launched ${ago(launched.at, now)} (${date(launched.at)}) on ${launched.branch} in ${tilde(launched.folder ?? "")}`);
  if (result.atKind === "finished") out(`  ${result.when} (${date(result.at)})`);
  if (launched?.pr?.number) out(`  PR ${repoNameOf(job, launched.pr) ?? ""}#${launched.pr.number}${launched.pr.url ? ` ${launched.pr.url}` : ""}`);
  if (jobProblems.length) out(`  unresolved:\n${jobProblems.map((p) => `    ⚠ ${p.code}: ${p.message} (since ${ago(p.since, now)}, ×${p.count})`).join("\n")}`);
  if (lastProblem) {
    const l = result.lastProblem;
    out(`  last ${l.type}: ${l.code ?? "stopped"} ${ago(l.at, now)}${l.count ? `, ×${l.count}` : ""}: ${l.message ?? l.reason}${jobProblems.some((p) => p.code === l.code) ? "" : " (resolved)"}`);
  }
  if (log) out(`  log: ${log}`);
  if (events.length) out(`  history:\n${events.map((e) => `    ${ago(e.at, now)} (${date(e.at)})  ${e.type}${e.code ? ` ${e.code}` : ""}`).join("\n")}`);
  return 0;
}

function validate(v, targets, base, out) {
  const { state, catalog, jobs, texts, dir } = loadAll(base);
  const items = targets.length
    ? targets.map((t) => {
      const path = t.endsWith(".json") || t.includes("/") ? resolve(expandHome(t)) : join(dir, `${t}.json`);
      return { id: basename(path, ".json"), text: existsSync(path) ? readFileSync(path, "utf8") : null, path };
    })
    : [...texts].map(([id, text]) => ({ id, text, path: join(dir, `${id}.json`) }));
  const results = items.map(({ id, text, path }) => text === null
    ? { id, file: path, errors: ["No such file."], warnings: [] }
    : (({ errors, warnings }) => ({ id, file: path, errors, warnings }))(checkJob(id, text, { jobs, state, catalog, repoExists: isRepo })));
  const failed = results.some((r) => r.errors.length);
  if (v.json) out(JSON.stringify({ ok: !failed, results }, null, 2));
  else {
    if (!results.length) out("No job files.");
    for (const r of results) {
      out(`${r.errors.length ? "✗" : "✓"} ${r.id}`);
      for (const e of r.errors) out(`    error: ${e}`);
      for (const w of r.warnings) out(`    warning: ${w}`);
    }
  }
  return failed ? 1 : 0;
}

/** Runs one command; resolves with the exit code. `out` prints a line. `readReport(appHome)`
 *  gives Usage Monitor's cached report ({ report } or { error }); tests pass their own. */
export function run(argv, { base = join(appHome(), "usage-queue"), out = console.log, now = Date.now(), readReport = readCachedReport } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        prompt: { type: "string" }, "prompt-file": { type: "string" }, title: { type: "string" }, repo: { type: "string" },
        agents: { type: "string" }, model: { type: "string", multiple: true }, effort: { type: "string", multiple: true },
        priority: { type: "string" }, permissions: { type: "string" }, pr: { type: "string" }, base: { type: "string" },
        after: { type: "string" }, auto: { type: "boolean" }, allocate: { type: "boolean" }, id: { type: "string" }, "dry-run": { type: "boolean" },
        all: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    out(`${e.message}\n\n${HELP}`);
    return 2;
  }
  const { values: v, positionals: [command, ...rest] } = parsed;
  if (!command || v.help || command === "help") { out(HELP); return command || v.help ? 0 : 2; }
  try {
    if (command === "add") return add(v, base, out);
    if (command === "list") return list(v, base, out, now);
    if (command === "summary") return summary(v, base, out, now, readReport);
    if (command === "status") return status(v, rest, base, out, now, readReport);
    if (command === "validate") return validate(v, rest, base, out);
    throw new UsageError(`Unknown command ${command}.`);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    out(v.json ? JSON.stringify({ error: e.message }) : `${e.message}\nRun with --help for usage.`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = run(process.argv.slice(2));
