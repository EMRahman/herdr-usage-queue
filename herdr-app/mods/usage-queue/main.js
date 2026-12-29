// Usage Queue: queue agent jobs and launch them on whichever subscription has allowance to spare.
//
// Three views of one mod:
// - the sidebar block (no props): active jobs, launch queue and recent completions, with a light per agent;
// - the job dialog ({ dialog: "job", id }): set or estimate the allocation and launch;
// - the add dialog ({ dialog: "add" }): a new job file; with { edit: id }, a queued job's details;
// - the dependency map ({ dialog: "map" }): active chains, with an option to see all jobs.
//
// Data lives at module scope, shared by every copy; a change bumps a shared revision so every
// copy redraws. Slow work (estimates, launches) runs in the sidebar copy, so closing a dialog
// doesn't cancel it.

import * as fs from "fs/promises";
import { Background, PathBuilder, View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, TextareaState, Textarea, TextView } from "gpui-base";
import {
  agents, checking, closeOverlay, exec, focused, knownAgents, notify, openOverlay, panes, pickFolder, props, run,
  setShared, settings, shared, spaces, terminals, theme, watchFolder,
} from "herdr";
import { agentOf, effortsOf, estimatorEffort, fitEffort, launchArgv, mergeCatalog, modelOf, PERMISSION_PROFILES, startArgs } from "./catalog.js";
import { cleanUpMerged, cleanupEntry } from "./cleanup.js";
import { DIALOG_WIDTH, dialogWidth, MAP, mapDialogSize, mapGeometry } from "./dialog.js";
import { SIZES, SIZE_TEXT } from "./estimate.js";
import { dependencyMap, mapDrop } from "./graph.js";
import { fetchPR, findPR, mergePR, myLogin, prHead, prResolution, rateLimit } from "./github.js";
import { MODELS_EVERY_MS } from "./models.js";
import { problemsOf, stoppedReason } from "./problems.js";
import { CLEANUP_RETRY_MS, GITHUB_LIMIT, githubLoad, thousands } from "./budget.js";
import { buildEstimatePrompt, jobTask, launchJob, runEstimate } from "./launch.js";
import { MAX_ROUNDS, doneNotIdle, reviewStep, roundMessage, sendArgs } from "./review.js";
import {
  agentAllocation, agentLights, allocationFor, applyJobFields, blockedBy, brakeSteps, canBrake, canWaitFor, classify, dueToLaunch, estimatorChoices,
  finishedAt, holdsSlot, isFinished, jobFields, jobId, newestFirst, jobText, PARALLEL, parallelOf, pinnedRoute, proposeRoute, recentlyUnblocked, routeOptions,
  routeStatus, settlingPools, slotOf, takenSlots, waitFor,
} from "./queue.js";
import { activeRepos, mainCheckout } from "./repos.js";
import { judgeAll, LIGHT_WORD, MIN_HEADROOM, MIN_HEADROOM_CHOICES, minHeadroomOf, RESERVE, RESERVE_CHOICES, reserveOf } from "./rule.js";
import { completionOrder, queuedStatus, sidebarLaunch, unblockedText } from "./sidebar.js";
import { suggestTitle, titleChoices } from "./title.js";
import { shortDuration, TIMING, timingOf } from "./timing.js";
import {
  deleteJob, ensureFolders, expandHome, hasProblem, loadCatalog, loadDraft, loadJobs, loadState, logPath, markStopped, paths,
  pruneLogs, readPools, record, refreshModels, reportProblem, resolveProblem, rewriteJob, saveDraft, setJobArchive, updateState, writeNewJob,
} from "./store.js";
import { ago, duration } from "./time.js";
import { trustedReviewersOf } from "./trusted-reviewers.js";

const ID = "usage-queue";
const REVISION = `${ID}.revision`;
/** The timings in force (Settings; see timing.js): how often things are checked, and for how long. */
const timing = () => timingOf(data.state);
/** Timers tick a little early or late: a check due within this much of its time goes now. */
const TICK_SLACK_MS = 5_000;
const PR_DONE = new Set(["merged", "closed", "needs-you", "ended"]);
/** A PR the queue stopped working on but that's still open: checked now and then for a merge,
 *  so a job waiting on it starts when you merge it yourself. */
const PR_LATE = new Set(["needs-you", "ended"]);
/** How long a launched agent has to show up before its absence is worth a notice. */
const AGENT_START_MS = 60_000;
const PR_MODE_TEXT = { off: "No PR", review: "Open a PR", merge: "PR + merge on approval" };
const BUSY_MS = 50_000;
const CLEAR_UNDO_MS = 8_000;
/** How long after typing in the prompt stops the title is suggested again. */
const TITLE_AFTER_MS = 1_200;
/** Shorter prompts don't say enough to name. */
const TITLE_MIN_PROMPT = 12;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
// Fixed light colors, as Usage Monitor's: their meaning shouldn't depend on the theme.
const LIGHT = { green: "#2fbf71", yellow: "#d4a72c", red: "#e5534b" };

// Each coding agent's logo, from Herdr's own program icons (its icons/ folder), as Usage Monitor
// shows them. An agent without one (a catalog addition) shows its name instead.
const AGENT_LOGOS = { claude: "icons/claude.svg", codex: "icons/codex.svg", agy: "icons/antigravity.svg" };

function agentLogo(t, agent) {
  const path = AGENT_LOGOS[agent.id];
  if (!path) return div().text_size(11.5).text_color(t.muted).child(agent.name);
  return image(path).w(13).h(13).flex_none();
}

const SIZE_LABEL = { s: "Small", m: "Medium", l: "Large" };

// --- Shared data ---

const data = {
  catalog: mergeCatalog(null),
  pools: [], judged: {}, readAt: 0, readError: "",
  state: { jobs: {} }, jobs: [], problems: [],
  loaded: false,
};
/** In-memory work running now, by job id. */
const running = {
  estimates: new Map(), allocations: new Set(), launches: new Map(), deletions: new Set(),
  brakes: new Map(), reviews: new Set(),
};
/** Each job's last estimate run, for the dialog. */
const lastRuns = new Map();
/** Work asked for by dialogs, run by a sidebar copy. */
const queue = [];
let workers = 0;
let reading = false;
let dispatching = false;
let archivePending = false;
let undoClear = null;
/** The add form as last typed: { title, titleManual, prompt, repo, agents, priority }, or null. undefined
 *  until read from draft.json. */
let draft = undefined;

function changed() {
  setShared(REVISION, ((shared(REVISION) ?? 0) + 1) % 1_000_000);
}

async function reloadJobs() {
  const state = await loadState();
  const { jobs, problems } = await loadJobs(state);
  const fresh = jobs.filter((j) => !state.jobs[j.id]?.createdAt);
  if (fresh.length) {
    const now = Date.now();
    // Jobs an agent queued with "allocate": true, allocated only on first sight, so one you
    // unallocate later stays that way.
    let allocated = [];
    // At startup the jobs load before the readings, so read catalog.json here if it matters.
    if (state.agentAllocate && fresh.some((j) => j.allocate)) {
      try { data.catalog = await loadCatalog(); } catch {}
    }
    data.state = await updateState((s) => {
      allocated = []; // a retried write runs this again
      for (const j of fresh) {
        if (s.jobs[j.id]?.createdAt) continue; // another reload saw it first
        s.jobs[j.id] = { ...(s.jobs[j.id] ?? {}), createdAt: now };
        const approval = agentAllocation(j, s, data.catalog, now);
        if (approval) { s.jobs[j.id].approval = approval; allocated.push([j, approval]); }
      }
    });
    for (const [j, { route, auto, pr, after }] of allocated) {
      await record({ type: "approved", job: j.id, route, auto, pr, after, by: "agent" });
      const agent = agentOf(data.catalog, route.agent);
      notify({ title: `Allocated by an agent: ${j.title}`, level: "info",
        body: `${agent?.name ?? route.agent} · ${route.model} · ${route.effort}${auto ? " · Auto: launches when there's allowance" : " · Saved: launch it from the queue"}.` });
    }
  } else {
    data.state = state;
  }
  Object.assign(data, { jobs, problems, loaded: true });
  changed();
}

/** Asks the agents for their models, hourly, without holding up the readings. */
let modelsAskedAt = 0;
async function refreshModelLists() {
  if (checking() || Date.now() - modelsAskedAt < MODELS_EVERY_MS) return;
  modelsAskedAt = Date.now();
  try {
    const installed = await installedAgents().catch(() => null);
    const { stale, unsized } = await refreshModels(installed);
    data.catalog = await loadCatalog();
    changed();
    await reportModelLists(stale, unsized);
  } catch (e) { // the last lists stay
    console.warn(`usage-queue: couldn't update the model lists: ${e}`);
  }
}

/** Ids of the catalog's agents that are installed. */
async function installedAgents() {
  const known = await knownAgents();
  return new Set(data.catalog.agents.filter((a) => known.some((k) => k.installed && k.run?.[0] === a.run[0])).map((a) => a.id));
}

const STALE_MODELS = "models-stale-";
/** The warnings about model lists that stopped updating, for the panel. */
const staleModelWarnings = () => Object.values(data.state.problems ?? {})
  .filter((p) => p.code.startsWith(STALE_MODELS)).map((p) => p.message);

/** Warns once about each model list that stopped updating, until it works again, and about each new
 *  model whose size isn't known. */
async function reportModelLists(stale, unsized) {
  for (const { id, message } of stale) {
    const first = !hasProblem(data.state, null, STALE_MODELS + id);
    await problemReported(null, { code: STALE_MODELS + id, message, where: "store.refreshModels" });
    if (first) notify({ title: message, body: "The queue keeps using the last list it read, so new or withdrawn models won't show.", level: "warning" });
  }
  const current = new Set(stale.map((s) => STALE_MODELS + s.id));
  for (const code of Object.keys(data.state.problems ?? {})) {
    if (code.startsWith(STALE_MODELS) && !current.has(code)) await problemResolved(null, code);
  }
  for (const { agent, models } of unsized) {
    const names = models.map((m) => m.label).join(", ");
    notify({ title: `New in ${agent.name}: ${names}`, level: "info",
      body: `Treated as mid-size. To change that, set "tiers" for ${agent.id} in catalog.json (see the README): ${models.map((m) => m.id).join(", ")}.` });
    await record({ type: "models-unsized", agent: agent.id, models: models.map((m) => m.id) });
  }
}

async function refreshReadings() {
  if (reading) return;
  reading = true;
  try {
    data.catalog = await loadCatalog();
    void refreshModelLists();
    data.pools = await readPools(hasScheduled() || hasRunning());
    data.readAt = Date.now();
    data.readError = "";
    if (hasProblem(data.state, null, "allowance-unreadable")) await problemResolved(null, "allowance-unreadable");
  } catch (e) {
    data.readError = String(e?.message ?? e);
    await problemReported(null, { code: "allowance-unreadable", message: `Couldn't read allowance: ${data.readError}`, where: "store.readPools" });
  } finally {
    reading = false;
  }
  data.judged = judgeAll(data.pools, Date.now(), reserveOf(data.state), minHeadroomOf(data.state));
  changed();
}

/** Queued jobs set to launch by themselves when there's allowance. */
const hasScheduled = () => classify(data.jobs, data.state).queued.some((job) => allocationFor(job, data.state)?.auto);
const hasRunning = () => data.jobs.some((job) => {
  const entry = jobState(job.id);
  const launched = entry.launched;
  if (launched?.pool && launched.pr && !PR_DONE.has(launched.pr.phase)) return true;
  if (!canBrake(entry) || (launched.noBrake && !launched.braked)) return false;
  const { status } = jobAgent(launched);
  return launched.braked || status === "working" || status === "blocked"
    || Date.now() - launched.at < timing().pollMs;
});

/** Brakes active jobs first, then gives jobs resuming and new Auto launches the shared pool slots. */
async function dispatch() {
  if (dispatching) return;
  dispatching = true;
  try {
    await refreshReadings();
    await applyBrakes();
    for (const job of dueNow()) {
      await doLaunch({ id: job.id, hash: job.hash, auto: true });
    }
  } finally {
    dispatching = false;
  }
}

/** Auto jobs to launch now (see dueToLaunch). */
const dueNow = (slots = busySlots(), now = Date.now()) => dueToLaunch(data.jobs, data.state, data.catalog, data.pools,
  data.judged, now, timing().settleMs, new Set(slots.keys()));

/** The slots running jobs hold now, slot → job (see takenSlots), with those of launches under way. */
function busySlots() {
  const statuses = {};
  for (const job of data.jobs) {
    const entry = jobState(job.id);
    if (holdsSlot(entry, "working")) statuses[job.id] = jobAgent(entry.launched).status;
  }
  const taken = takenSlots(data.jobs, data.state, statuses);
  const mode = parallelOf(data.state);
  for (const id of running.launches.keys()) {
    const job = jobById(id);
    const route = job && allocationFor(job, data.state)?.route;
    if (route) taken.set(slotOf(route, mode), job);
  }
  return taken;
}

/** The running job an Auto job waits for a free slot behind, or null. */
function slotHolder(job, busy = busySlots()) {
  const route = allocationFor(job, data.state)?.route;
  const holder = route ? busy.get(slotOf(route, parallelOf(data.state))) : null;
  return holder && holder.id !== job.id ? holder : null;
}

const launchBusy = (id) => running.launches.has(id) || running.allocations.has(id) || running.deletions.has(id);

const jobById = (id) => data.jobs.find((j) => j.id === id) ?? null;
const jobState = (id) => data.state.jobs?.[id] ?? {};
const currentVersion = (job, entry) => entry?.hash === job.hash ? entry : null;
const lights = () => agentLights(data.catalog, data.pools, data.judged);
const lightLines = () => lights().map((l) => `${l.agent.id}: ${l.judgement.light} (${l.judgement.reason})`);
const jobRouteStatus = (job, route) => routeStatus(data.catalog, route, data.pools, data.judged, job.permissions);

/** Snapshot the scheduler's candidates and the extra gates checked at launch time. */
function queueDisplay() {
  const now = Date.now();
  const slots = busySlots();
  const due = new Set(dueNow(slots, now).map((job) => job.id));
  const settling = settlingPools(data.state, data.judged, now, timing().settleMs);
  return (job, wait = blockedBy(job, data.jobs, data.state)) => {
    const id = job.id;
    const allocation = allocationFor(job, data.state);
    const { pool, judgement } = allocation ? jobRouteStatus(job, allocation.route) : {};
    const estimate = currentVersion(job, running.estimates.get(id));
    const busy = launchBusy(id);
    const operation = running.launches.has(id) ? "Launching…" : running.deletions.has(id) ? "Deleting…"
      : running.allocations.has(id) ? "Saving…" : !allocation && !wait && estimate && !estimate.failed ? "Estimating…" : null;
    const status = queuedStatus({ allocation, wait, judgement, operation, paused: data.state.paused,
      holder: allocation?.auto ? slotHolder(job, slots) : null, poolBusy: pool && poolBusy(pool.id),
      settling: settling.has(pool?.id), due: due.has(id) });
    return { allocation, wait, judgement, busy, status, unblocked: !wait && recentlyUnblocked(job, data.jobs, data.state, now) };
  };
}

/** A job's allowance: its saved or proposed route's, else its agents' best. */
function jobLight(job) {
  const s = jobState(job.id);
  const route = allocationFor(job, data.state)?.route
    ?? (currentVersion(job, s.estimate) ? s.proposal : null)
    ?? pinnedRoute(data.catalog, job);
  if (route) return jobRouteStatus(job, route).judgement;
  const own = lights().filter((l) => job.agents.includes(l.agent.id)).map((l) => l.judgement);
  const rank = { green: 2, yellow: 1, red: 0 };
  return own.sort((a, b) => rank[b.light] - rank[a.light])[0] ?? { light: "red", reason: "None of this job's agents has a reading" };
}

// --- Work: estimates and launches ---

async function doEstimate({ id, hash, agentId, modelId }) {
  const job = jobById(id);
  const agent = agentOf(data.catalog, agentId);
  const model = modelOf(agent, modelId);
  if (!job || job.hash !== hash || !agent || !model || running.estimates.has(id)) return;
  const effort = estimatorEffort(agent, model.id);
  running.estimates.set(id, { hash, label: `${agent.name} ${model.label}`, startedAt: Date.now(), error: "" });
  changed();
  const by = { agent: agent.id, model: model.id, effort, label: `${agent.name} ${model.label}` };
  await record({ type: "estimate-started", job: id, by });
  let prompt = "";
  try {
    prompt = await buildEstimatePrompt(job, data.catalog, lightLines());
    lastRuns.set(id, { hash, by, prompt, reply: "", log: null });
    changed();
    const { estimate, reply, log } = await runEstimate({ job, catalog: data.catalog, agent, model: model.id, effort, prompt });
    lastRuns.set(id, { hash, by, prompt, reply, log });
    const proposal = proposeRoute(data.catalog, estimate, data.pools, data.judged, job.permissions);
    data.state = await updateState((s) => {
      s.jobs[id] = {
        ...(s.jobs[id] ?? {}),
        estimate: { at: Date.now(), hash: job.hash, by: { agent: agent.id, model: model.id, effort }, ...estimate },
        proposal,
      };
    });
    await record({ type: "estimated", job: id, estimate, proposal, log });
    running.estimates.delete(id);
  } catch (e) {
    const error = String(e?.message ?? e);
    running.estimates.set(id, { ...running.estimates.get(id), error, failed: true });
    lastRuns.set(id, { hash, by, prompt, reply: e?.reply ?? "", stderr: e?.stderr ?? "", log: e?.log ?? null });
    await record({ type: "estimate-failed", job: id, error, log: e?.log ?? null });
  }
  changed();
}

async function doLaunch({ id, hash, auto = false }) {
  const job = jobById(id);
  if (!job || job.hash !== hash || launchBusy(id)) return;
  const allocation = allocationFor(job, data.state);
  if (!allocation || currentVersion(job, jobState(id).launched) || (auto && (!allocation.auto || data.state.paused))) return;
  const wait = blockedBy(job, data.jobs, data.state);
  if (wait) return notify({ title: `${job.title}: waiting`, body: `It waits for ${wait.job.title}, which ${wait.why}.`, level: "warning" });
  const { route } = allocation;
  const { agent, judgement, pool } = jobRouteStatus(job, route);
  if (!agent) return notify({ title: "Can't launch", body: `Unknown agent ${route.agent}.`, level: "error" });
  if (judgement.light === "red") {
    return notify({ title: `${job.title}: not yet`, body: judgement.reason, level: "warning" });
  }
  if (auto && (settlingPools(data.state, data.judged, Date.now(), timing().settleMs).has(pool.id) || poolBusy(pool.id) || slotHolder(job))) return;
  running.launches.set(id, pool.id);
  changed();
  try {
    const prMode = allocation.pr ?? job.pr ?? "off";
    const launched = await launchJob({ job, agent, model: route.model, effort: route.effort, pr: prMode });
    const entry = { at: Date.now(), hash: job.hash, route, pool: pool.id, light: judgement.light, permissions: job.permissions, ...launched };
    if (prMode !== "off") {
      entry.pr = { mode: prMode, phase: "working", number: null, url: "", rounds: 0, handled: [], sentAt: 0, terminal: null, changedAt: Date.now() };
    }
    data.state = await updateState((st) => { st.jobs[id] = { ...(st.jobs[id] ?? {}), launched: entry }; });
    if (hasProblem(data.state, id, "launch-failed")) await problemResolved(id, "launch-failed");
    await record({ type: "launched", job: id, auto, route, pool: pool?.id ?? null, light: judgement.light, reason: judgement.reason, ...launched });
    notify({ title: `${auto ? "Allowance is back: launched" : "Launched"}: ${job.title}`, body: `${routeText(route)} in ${launched.branch}, from ${baseText(launched.base)}`
      + (launched.base.note ? `\n${launched.base.note}` : ""), level: launched.base.note ? "warning" : "info" });
  } catch (e) {
    const error = String(e?.message ?? e);
    await record({ type: "launch-failed", job: id, route, error });
    await problemReported(id, { code: "launch-failed", message: error, where: "launch.launchJob", cwd: expandHome(job.repo), stderr: e?.stack ?? error }, true);
    notify({ title: `Couldn't launch ${job.title}`, body: error, level: "error" });
  } finally {
    running.launches.delete(id);
    changed();
  }
}

// --- Problems: warnings, errors and stopped jobs (see problems.js) ---

/** Notes a problem (see store.reportProblem); never throws, so logging can't break the work it watches. */
async function problemReported(id, p, fatal = false) {
  try {
    data.state = await reportProblem(id, p, { fatal });
    changed();
  } catch (e) {
    console.warn(`usage-queue: couldn't note a problem: ${e}`);
  }
}

async function problemResolved(id, code) {
  try {
    data.state = await resolveProblem(id, code);
    changed();
  } catch (e) {
    console.warn(`usage-queue: couldn't clear a problem: ${e}`);
  }
}

/** What a failed step says about itself: gh errors carry the folder, exit code, signal and stderr. */
function problemOf(code, e, where) {
  return { code, message: String(e?.message ?? e), where, cwd: e?.cwd ?? null, stderr: e?.stderr ?? "", argv: e?.argv,
    exitCode: e?.exitCode, signal: e?.signal };
}

/** Every launched job that should be working: is its worktree there, and its agent? If not it's
 *  `stopped`, and waits for you in needs-you rather than sitting in "working". */
async function checkLiveness() {
  const now = Date.now();
  for (const job of data.jobs) {
    const launched = jobState(job.id).launched;
    if (!launched || launched.hash !== job.hash || launched.stopped || isFinished(jobState(job.id)) || running.launches.has(job.id)) continue;
    const w = launched.pr;
    if (w && PR_DONE.has(w.phase)) continue;
    const folderExists = await fs.exists(launched.folder);
    const { status } = jobAgent(launched);
    const why = stoppedReason({ launched, folderExists, agentStatus: status, now, startMs: AGENT_START_MS });
    if (why?.code === "agent-exited" && w && !w.number) {
      // The agent may have opened its PR and exited before the queue saw it work: look first.
      let found = null;
      try { found = await findPR(launched.folder, launched.branch); } catch { continue; }
      if (found) {
        await patchWatch(job.id, { number: found.number, url: found.url, phase: "in-review", changedAt: now });
        await record({ type: "pr-opened", job: job.id, number: found.number, url: found.url });
        continue;
      }
    }
    if (why) {
      if (await markStopped(job.id, launched, why)) {
        data.state = await loadState();
        notify({ title: `Stopped: ${job.title}`, body: `${why.reason}. It needs you.`, level: "warning" });
        changed();
      }
    } else if (status && now - (launched.seenAt ?? 0) > 120_000) {
      await patchLaunch(job.id, launched, (run) => { run.seenAt = now; });
    }
  }
}

// --- After launch: the allowance brake ---

const within = (folder) => (cwd) => !!cwd && (cwd === folder || cwd.startsWith(`${folder}/`));
const poolBusy = (id) => [...running.launches.values(), ...running.brakes.values()].includes(id);

/** Find the job's own agent. Keep the terminal identity once known, and leave ambiguous panes alone. */
function jobAgent(launched) {
  const inFolder = within(launched.folder);
  const local = new Map(spaces().filter((sp) => !sp.machine).map((sp) => [sp.id, sp.folder]));
  const all = panes();
  const paneById = new Map(all.map((p) => [p.pane, p]));
  // While the job's own space is open, its agent is there: another space's agent that is only
  // visiting the folder (say, someone looking into the job) isn't the job's.
  const own = new Set([...local].filter(([, folder]) => folder === launched.folder).map(([id]) => id));
  const candidates = agents().filter((a) => own.size ? own.has(a.space)
    : local.has(a.space) && inFolder(paneById.get(a.pane)?.cwd));
  const terminal = launched.terminal ?? launched.pr?.terminal;
  const agent = terminal ? candidates.find((a) => a.address === terminal) : candidates.length === 1 ? candidates[0] : null;
  if (agent) return { agent, status: agent.status };
  const starting = all.some((p) => p.terminal && p.program?.agent && inFolder(p.cwd) && !p.status);
  return { agent: null, status: candidates.length || starting ? undefined : null };
}

async function patchLaunch(id, launched, change) {
  data.state = await updateState((s) => {
    const current = s.jobs[id]?.launched;
    if (current && current.at === launched.at && current.branch === launched.branch) change(current);
  });
  changed();
}

/** Types a message to an agent that isn't working. When the queue saw it "idle" but hc finds it
 *  "done", the guarded send is refused every time; send it again without the guard. */
async function hcSend(address, status, message) {
  const r = await exec("hc", sendArgs(address, status, message), { timeout: 75_000 });
  if (r.code === 0 || status !== "idle" || !doneNotIdle(hcError(r))) return r;
  return exec("hc", sendArgs(address, "done", message), { timeout: 75_000 });
}

const hcError = (result) => {
  try {
    const message = JSON.parse(result.stderr)?.error?.message;
    if (message) return message;
  } catch {}
  return (result.stderr || result.stdout).trim().split("\n").at(-1) || `exit ${result.code}`;
};

async function interruptJob(job, launched, agent, step, reason) {
  const initial = step === "brake";
  const braked = initial ? { at: Date.now(), reason, pool: launched.pool, attempts: 1 }
    : { ...launched.braked, attempts: launched.braked.attempts + 1 };
  // Persist the brake before interrupting: the idle notification can arrive during hc interrupt.
  await patchLaunch(job.id, launched, (run) => { run.braked = braked; run.terminal = agent.address; });
  if (initial) await record({ type: "braked", job: job.id, ...braked });
  let outcome = "stopped", error;
  const current = jobState(job.id).launched;
  const live = jobAgent(launched);
  if (live.status === "working" && live.agent.address === agent.address && current?.at === launched.at &&
    current.braked && !current.noBrake && canBrake(jobState(job.id))) {
    try {
      const result = await exec("hc", ["interrupt", agent.address, "--json"], { timeout: 15_000 });
      if (result.code !== 0) throw new Error(hcError(result));
      outcome = JSON.parse(result.stdout).outcome;
      if (outcome !== "stopped" && outcome !== "exited") error = `hc interrupt reported ${outcome}.`;
    } catch (e) {
      error = String(e?.message ?? e);
    }
  }
  const stopped = !error && outcome === "stopped";
  await patchLaunch(job.id, launched, (run) => {
    if (run.braked) Object.assign(run.braked, { stopped, error });
  });
  if (initial) {
    const until = whenOpen(data.judged[launched.pool] ?? {});
    const pool = data.pools.find((p) => p.id === launched.pool)?.name ?? launched.pool;
    notify({ title: `${error ? "Braking" : "Braked"}: ${job.title}`,
      body: `${pool} · ${reason}.${until ? ` Resumes when allowance is back (reset ${until}).` : ""}`, level: "warning" });
  }
  if (error && braked.attempts >= 2) {
    await record({ type: "brake-failed", job: job.id, error });
    notify({ title: `Couldn't stop ${job.title}`, body: `${error} You can stop the agent in its pane.`, level: "error" });
  }
}

/** A replacement uses the exact argv of the last launch, including its permission flags. */
function restartAgent(job, launched, task) {
  const route = launched.route;
  const argv = launched.argv ?? launchArgv(agentOf(data.catalog, route.agent), route.model, route.effort, launched.permissions);
  run("space.new", { name: job.title, folder: launched.folder, ...startArgs(agentOf(data.catalog, route?.agent), argv, task), focus: false });
}

async function resumeJob(job, launched, agent) {
  const restart = !agent;
  if (restart) {
    const branch = await gitIn(launched.folder, ["branch", "--show-current"]);
    if (!branch.ok || branch.out !== launched.branch) throw new Error("The job's worktree or branch is no longer available.");
  }
  const entry = jobState(job.id);
  const live = jobAgent(launched);
  const reading = data.judged[launched.pool];
  if (!entry.launched?.braked || entry.launched.at !== launched.at || !canBrake(entry) || data.state.paused ||
    (!entry.launched.noBrake && (!reading || reading.light === "red"))) return;
  if (restart) {
    if (live.status !== null || jobById(job.id)?.hash !== launched.hash) return;
    const task = `Earlier work on this job is in this worktree (branch ${launched.branch}): check git status and git log first.\n\n`;
    restartAgent(job, launched, task + jobTask(job, launched, launched.pr?.mode ?? "off"));
  } else {
    if (!live.agent || live.agent.address !== agent.address || !["idle", "done"].includes(live.status)) return;
    const message = entry.launched.noBrake ? "Carry on where you left off." : "The allowance is back. Carry on where you left off.";
    const result = await hcSend(agent.address, live.status, message);
    if (result.code !== 0) throw new Error(hcError(result));
  }
  const now = Date.now();
  await patchLaunch(job.id, launched, (run) => {
    delete run.braked;
    delete run.finishedAt;
    run.resumedAt = now;
    run.worked = !restart;
    if (restart) delete run.terminal;
    if (run.pr) Object.assign(run.pr, { terminal: restart ? null : agent.address, changedAt: now, idleNoted: false, goneNoted: false, worked: false });
  });
  await record({ type: "resumed", job: job.id, pool: launched.pool, restarted: restart });
}

async function applyBrakes() {
  const statuses = Object.fromEntries(data.jobs.filter((job) => canBrake(jobState(job.id)))
    .map((job) => [job.id, jobAgent(jobState(job.id).launched).status]));
  for (const { job } of brakeSteps(data.jobs, data.state, data.judged, statuses, Date.now(), timing().settleMs)) {
    const launched = jobState(job.id).launched;
    if (!launched || running.reviews.has(job.id) || running.deletions.has(job.id) || running.allocations.has(job.id)) continue;
    const { agent, status } = jobAgent(launched);
    const [action] = brakeSteps([job], data.state, data.judged, { [job.id]: status }, Date.now(), timing().settleMs);
    if (!action) continue;
    const { step, reason } = action;
    if ((step === "resume" || step === "restart") && poolBusy(launched.pool)) continue;
    running.brakes.set(job.id, launched.pool);
    try {
      if (step === "brake" || step === "retry") await interruptJob(job, launched, agent, step, reason);
      else if (step === "resume" || step === "restart") await resumeJob(job, launched, agent);
      else if (step === "observed-stop") await patchLaunch(job.id, launched, (run) => {
        if (run.braked) run.braked.stopped = true;
      });
      else if (step === "taken-over") {
        await patchLaunch(job.id, launched, (run) => {
          delete run.braked;
          delete run.finishedAt;
          run.takenOver = true;
          if (run.pr) run.pr.changedAt = Date.now();
        });
        await record({ type: "taken-over", job: job.id, pool: launched.pool });
      }
    } catch (e) {
      const error = String(e?.message ?? e);
      if (error !== launched.braked?.error) {
        await patchLaunch(job.id, launched, (run) => { if (run.braked) run.braked.error = error; });
        notify({ title: `Couldn't ${step} ${job.title}`, body: error, level: "error" });
      }
    } finally {
      running.brakes.delete(job.id);
    }
  }
}

async function letFinish(job, launched) {
  await patchLaunch(job.id, launched, (run) => { run.noBrake = true; });
  await record({ type: "no-brake", job: job.id });
}

// --- After launch: the PR and its review rounds ---

const polledAt = new Map();

async function patchWatch(id, changes) {
  data.state = await updateState((s) => {
    const w = s.jobs[id]?.launched?.pr;
    if (w) Object.assign(w, changes);
  });
  changed();
}

/** The space a launched job's agent runs in (its worktree folder), or null once it's gone. */
function agentSpace(job) {
  const folder = jobState(job.id).launched?.folder;
  if (!folder) return null;
  const all = panes();
  return spaces().find((sp) => sp.folder === folder
    || sp.tabs?.some((tab) => all.some((p) => p.tab === tab.id && p.cwd?.startsWith(folder)))) ?? null;
}

const canSendRound = (launched) => launched && !launched.braked &&
  (!launched.resumedAt || Date.now() - launched.resumedAt >= 30_000) &&
  (launched.noBrake || !launched.pool || (data.judged[launched.pool] && data.judged[launched.pool].light !== "red"));

/** Hands a review round to the job's agent, or to a new one in its worktree if it's gone.
 *  Returns "" when it went, else why it didn't. */
async function sendRound(job, launched, agent, message) {
  if (agent) {
    const r = await hcSend(agent.address, agent.status, message);
    if (r.code === 0) return "";
    return `hc send to ${agent.address} (${agent.status}) failed: ${hcError(r)}`;
  }
  restartAgent(job, launched, `You're continuing work on this branch (${launched.branch}), which has an open pull request.\n\n${message}`);
  return "";
}

/** Checks every launched job that's waiting for its PR or under review, and takes the next step. */
async function watchPRs() {
  const now = Date.now();
  for (const job of data.jobs) {
    if (running.brakes.has(job.id) || running.reviews.has(job.id)) continue;
    const launched = jobState(job.id).launched;
    if (launched?.stopped) continue;
    if (launched && !launched.pr) await trackFinish(job.id, launched);
    const w = launched?.pr;
    if (w && PR_LATE.has(w.phase)) await lateCheck(job, launched, w, now);
    if (!w || PR_DONE.has(w.phase)) continue;
    const id = job.id;
    const { agent, status } = jobAgent(launched);
    if (agent && agent.address !== w.terminal) await patchWatch(id, { terminal: agent.address });
    if (agent && w.goneNoted) await patchWatch(id, { goneNoted: false });
    if (status === "working" && !w.worked) await patchWatch(id, { worked: true });
    if (now - (polledAt.get(id) ?? 0) < timing().prPollMs - TICK_SLACK_MS) continue;
    polledAt.set(id, now);
    if (!jobState(id).launched?.braked && now - (w.changedAt ?? launched.at) > timing().watchForMs) {
      await patchWatch(id, { phase: "ended" });
      notify({ title: `Stopped watching: ${job.title}`, body: `Nothing happened for ${duration(timing().watchForMs)}.`, level: "info" });
      continue;
    }
    const idle = status === null || status === "idle" || status === "done";
    let sending = false;
    try {
      if (!w.number) {
        const found = await findPR(launched.folder, launched.branch);
        if (hasProblem(data.state, id, "gh-failed")) await problemResolved(id, "gh-failed");
        if (found) {
          await patchWatch(id, { number: found.number, url: found.url, phase: "in-review", changedAt: now });
          await record({ type: "pr-opened", job: id, number: found.number, url: found.url });
          notify({ title: `PR #${found.number} opened: ${job.title}`, body: "Watching it for reviews.", level: "info" });
        } else if (w.worked && agent && idle && !w.idleNoted && !running.brakes.has(id) && !jobState(id).launched?.braked) {
          await patchWatch(id, { idleNoted: true });
          notify({ title: `${job.title}: no PR yet`, body: "The agent stopped without opening one. It may be asking you something.", level: "warning" });
        } else if (status === null && !w.goneNoted && now - launched.at > AGENT_START_MS && !jobState(id).launched?.braked) {
          // Its agent exited (or never started: a bad flag ends it at once) without opening a PR.
          await patchWatch(id, { goneNoted: true });
          await record({ type: "agent-gone", job: id });
          notify({ title: `${job.title}: its agent isn't running`, body: "It exited without opening a PR. Look in the job's space for why.", level: "warning" });
        }
        continue;
      }
      const pr = await fetchPR(launched.folder, w.number);
      // GitHub answered: an earlier failure to reach it is over (a failed send clears on its own).
      if (w.error && !w.sendFailed) await patchWatch(id, { error: undefined });
      if (hasProblem(data.state, id, "gh-failed")) await problemResolved(id, "gh-failed");
      const me = await myLogin(launched.folder);
      const current = jobState(id).launched;
      if (!current || current.at !== launched.at || !current.pr || PR_DONE.has(current.pr.phase)) continue;
      const step = reviewStep(pr, current.pr, me, trustedReviewersOf(data.state),
        idle && canSendRound(current), Boolean(current.braked || running.brakes.has(id)));
      if (step.action === "merged" || step.action === "closed") {
        await patchWatch(id, { phase: step.action, changedAt: step.action === "merged" ? pr.mergedAt : now });
        await record({ type: `pr-${step.action}`, job: id, number: w.number });
        if (step.action === "merged") await queueCleanup(job, launched, w.number);
      } else if (step.action === "merge") {
        try {
          const how = await mergePR(launched.folder, w.number);
          await patchWatch(id, { phase: "merged", changedAt: Date.now() });
          await record({ type: "pr-merged", job: id, number: w.number, how, by: "queue" });
          await queueCleanup(job, launched, w.number);
          notify({ title: `Merged PR #${w.number}: ${job.title}`, body: `It got a 👍 (${how}).`, level: "info" });
        } catch (e) {
          await patchWatch(id, { phase: "needs-you", error: String(e?.message ?? e), changedAt: now });
          notify({ title: `Couldn't merge PR #${w.number}`, body: String(e?.message ?? e), level: "error" });
        }
      } else if (step.action === "approved") {
        // Still watched after this, until you merge it: a job may be waiting on it.
        if (w.phase === "approved") continue;
        await patchWatch(id, { phase: "approved", changedAt: now });
        await record({ type: "pr-approved", job: id, number: w.number });
        notify({ title: `👍 on PR #${w.number}: ${job.title}`, body: "Ready for you to merge.", level: "info" });
      } else if (step.action === "needs-you") {
        await patchWatch(id, { phase: "needs-you", changedAt: now });
        await record({ type: "pr-needs-you", job: id, number: w.number });
        notify({ title: `PR #${w.number} needs you: ${job.title}`, body: `${MAX_ROUNDS} review rounds are done and there are new comments.`, level: "warning" });
      } else if (step.action === "address") {
        const live = jobAgent(current);
        if (running.reviews.has(id) || running.brakes.has(id) || !canSendRound(current) ||
          (live.status !== null && live.status !== "idle" && live.status !== "done")) continue;
        const round = (w.rounds ?? 0) + 1;
        const message = roundMessage({ round, number: w.number, url: w.url, branch: launched.branch, items: step.items, mode: w.mode });
        running.reviews.add(id);
        sending = true;
        const failed = await sendRound(job, current, live.agent, message);
        if (!failed) {
          await patchWatch(id, {
            rounds: round, sentAt: now, changedAt: now, handled: [...(w.handled ?? []), ...step.items.map((x) => x.id)],
            terminal: live.agent?.address ?? null, error: undefined, sendFailed: undefined,
          });
          if (!live.agent) await patchLaunch(id, current, (run) => { delete run.terminal; });
          await record({ type: "pr-round", job: id, number: w.number, round, comments: step.items.length });
          notify({ title: `Review round ${round}/${MAX_ROUNDS}: ${job.title}`, body: `${step.items.length} comment(s) sent to the agent.`, level: "info" });
        } else {
          // Tried again on the next poll; you hear about it once, not every 30 seconds.
          await patchWatch(id, { error: failed, sendFailed: true });
          if (!w.sendFailed) {
            await record({ type: "pr-round-failed", job: id, number: w.number, round, error: failed });
            notify({ title: `Couldn't send review round ${round}: ${job.title}`, body: `${failed}\nIt tries again every 30 seconds.`, level: "warning" });
          }
        }
      }
    } catch (e) {
      await patchWatch(id, { error: String(e?.message ?? e) });
      await problemReported(id, problemOf("gh-failed", e, "github.js (pull request poll)"));
    } finally {
      if (sending) running.reviews.delete(id);
    }
  }
}

/** A PR the queue stopped working on: merged or closed since, by you? */
async function lateCheck(job, launched, w, now) {
  if (!w.number || now - (w.changedAt ?? launched.at) > timing().lateForMs) return;
  if (now - (polledAt.get(job.id) ?? 0) < timing().latePollMs - TICK_SLACK_MS) return;
  polledAt.set(job.id, now);
  try {
    const { state, mergedAt } = await prResolution(launched.folder, w.number);
    if (state === "OPEN") return;
    const phase = state === "MERGED" ? "merged" : "closed";
    await patchWatch(job.id, { phase, changedAt: phase === "merged" ? mergedAt : now, error: undefined, sendFailed: undefined });
    await record({ type: `pr-${phase}`, job: job.id, number: w.number, late: true });
    if (phase === "merged") {
      await queueCleanup(job, launched, w.number);
      const waiting = data.jobs.filter((j) => waitFor(j, data.state) === job.id && !currentVersion(j, jobState(j.id).launched));
      if (waiting.length) notify({ title: `PR #${w.number} merged: ${job.title}`, body: `${waiting.map((j) => j.title).join(", ")} can launch now.`, level: "info" });
    }
  } catch {}
}

// --- After a merge: the job's worktree and branches (see cleanup.js) ---

const CLOSING = "Closing its space first.";
const cleanupTriedAt = new Map();
/** Terminals of spaces closed for a cleanup, by worktree folder: it waits until they stop. */
const closingTerminals = new Map();
let cleaning = false;

/** Queues a merged job's worktree and branches for removal. They're kept in state apart from
 *  the job, so deleting the job doesn't leave them behind. */
async function queueCleanup(job, launched, number) {
  if (!launched?.branch || !number || launched.cleanupQueued) return;
  try {
    data.state = await updateState((s) => {
      s.cleanups ??= {};
      s.cleanups[launched.branch] ??= cleanupEntry(job, launched, number);
      if (s.jobs[job.id]?.launched) s.jobs[job.id].launched.cleanupQueued = true;
    });
    changed();
  } catch {
    // Not queued: runCleanups queues merged jobs it finds without one.
  }
}

/** What's open in a worktree: { busy } says why it can't be closed now ("" if it can), and
 *  `spaces` are the job's own spaces there, safe to close. */
function folderUse(folder) {
  const inIt = within(folder);
  const all = panes();
  const cwdOf = new Map(all.map((p) => [p.pane, p.cwd]));
  const result = (busy, own = []) => ({ busy, spaces: own });
  if (agents().some((a) => inIt(cwdOf.get(a.pane)) && (a.status === "working" || a.status === "blocked"))) {
    return result("Its agent is still working.");
  }
  const stopping = closingTerminals.get(folder);
  if (stopping && terminals().some((t) => t.state === "live" && stopping.has(t.address))) {
    return result("Its terminals haven't stopped yet.");
  }
  closingTerminals.delete(folder);
  const own = [];
  for (const sp of spaces()) {
    const tabs = new Set((sp.tabs ?? []).map((tab) => tab.id));
    const mine = all.filter((p) => tabs.has(p.tab) && p.terminal);
    if (!inIt(sp.folder) && !mine.some((p) => inIt(p.cwd))) continue;
    // Only the job's own space is closed: one you opened elsewhere waits for you.
    if (!inIt(sp.folder)) return result(`A terminal in the ${sp.name} space is in it.`);
    if (mine.some((p) => !inIt(p.cwd))) return result(`The ${sp.name} space has terminals outside it.`);
    if (sp.active) return result("Its space is on screen.");
    own.push(sp);
  }
  return result("", own);
}

/** cleanUpMerged's freeFolder: closes the job's space, then waits for its terminals to stop. */
async function closeFolder(folder) {
  const use = folderUse(folder);
  if (use.busy || !use.spaces.length) return use.busy;
  const tabs = new Set(use.spaces.flatMap((sp) => (sp.tabs ?? []).map((tab) => tab.id)));
  closingTerminals.set(folder, new Set(panes().filter((p) => p.terminal && tabs.has(p.tab)).map((p) => p.terminal)));
  for (const sp of use.spaces) run("space.close", { id: sp.id, confirmed: true });
  return CLOSING;
}

async function gitIn(cwd, args, timeout = 30_000) {
  const r = await exec("git", args, { cwd, timeout });
  return { ok: r.code === 0, out: r.stdout.trim(), err: r.stderr.trim() };
}

/** Each folder's main checkout (or null), by folder: asked once per folder while the mod runs. */
const checkouts = new Map();
const checkoutOf = (folder) => {
  const path = expandHome(folder);
  if (!checkouts.has(path)) checkouts.set(path, mainCheckout(gitIn, path).catch(() => null));
  return checkouts.get(path);
};

/** Repos for the add dialog: the focused pane's, those open in spaces, then recent jobs'. */
function repoChoices(focusedFolder) {
  const open = [];
  for (const sp of spaces()) if (!sp.machine && sp.folder) open.push(sp.folder);
  for (const p of panes()) if (p.cwd) open.push(p.cwd);
  const recent = [...data.jobs]
    .sort((a, b) => (data.state.jobs[b.id]?.createdAt ?? 0) - (data.state.jobs[a.id]?.createdAt ?? 0))
    .map((j) => j.repo);
  return activeRepos([focusedFolder, ...open, ...recent].map(expandHome), checkoutOf);
}

let logsSweptAt = 0;
/** Deletes logs of jobs finished (or deleted) a week ago; looks hourly. */
async function sweepLogs() {
  if (Date.now() - logsSweptAt < 3_600_000) return;
  logsSweptAt = Date.now();
  try { await pruneLogs(data.state); } catch (e) { console.warn(`usage-queue: couldn't prune logs: ${e}`); }
}

/** Removes merged jobs' worktrees and branches when nothing would be lost (see cleanup.js). */
async function runCleanups() {
  if (cleaning) return;
  cleaning = true;
  try {
    // Merged before cleanups were queued: queue them now.
    for (const job of data.jobs) {
      const launched = jobState(job.id).launched;
      if (launched?.pr?.phase === "merged" && !launched.cleanupQueued) await queueCleanup(job, launched, launched.pr.number);
    }
    for (const entry of Object.values(data.state.cleanups ?? {})) {
      const now = Date.now();
      if (now - (cleanupTriedAt.get(entry.branch) ?? 0) < CLEANUP_RETRY_MS) continue;
      const late = now - entry.at > timing().cleanupForMs;
      // While its agent works or its space is on screen, wait without asking GitHub.
      const busy = folderUse(entry.folder).busy;
      if (busy && !late) continue;
      cleanupTriedAt.set(entry.branch, now);
      let result;
      try {
        if (late) {
          result = { status: "kept", reason: `Gave up after ${duration(timing().cleanupForMs)} of waiting${busy ? `: ${busy}` : "."}`, removed: [] };
        } else {
          const repo = expandHome(entry.repo);
          const head = await prHead(repo, entry.number);
          result = head.state && head.state !== "MERGED"
            ? { status: "kept", reason: `PR #${entry.number} is ${head.state.toLowerCase()} now.`, removed: [] }
            // Both the folder as launched (what its space uses; git may resolve links) and where git
            // says the worktree is now (`git worktree move`): the one removed must be free.
            : await cleanUpMerged({
              git: gitIn, repo, branch: entry.branch, number: entry.number, headOid: head.headRefOid,
              freeFolder: async (path) => (await closeFolder(entry.folder)) || (path !== entry.folder ? await closeFolder(path) : ""),
            });
        }
      } catch (e) {
        result = { status: "wait", reason: String(e?.message ?? e), removed: [] };
      }
      if (result.status === "wait") {
        // A space it just closed: look again on the next pass rather than in two minutes.
        if (result.reason === CLOSING) cleanupTriedAt.delete(entry.branch);
        continue;
      }
      closingTerminals.delete(entry.folder);
      data.state = await updateState((s) => { delete s.cleanups?.[entry.branch]; });
      await record({ type: "cleanup", job: entry.job, branch: entry.branch, number: entry.number, ...result });
      if (late) await problemReported(entry.job, { code: "cleanup-gave-up", message: result.reason, where: "cleanup.cleanUpMerged", cwd: entry.folder }, true);
      if (result.status === "kept") {
        notify({ title: `Kept ${entry.branch}`, body: `${entry.title}: ${result.reason}`, level: "warning" });
      }
      changed();
    }
  } finally {
    cleaning = false;
  }
}

/** Marks a launched job finished by hand (or takes that back), so jobs waiting on it can launch.
 *  Its PR, if any, is still watched as before. */
async function markFinished(job, on) {
  data.state = await updateState((s) => {
    const entry = s.jobs[job.id];
    const launched = entry?.launched;
    if (!launched) return;
    if (on) launched.markedFinishedAt = Date.now();
    else {
      delete launched.markedFinishedAt;
      if (!isFinished(entry)) delete launched.archivedAt;
    }
  });
  await record({ type: on ? "marked-finished" : "unmarked-finished", job: job.id });
  changed();
}

function archiveTarget(job, run) {
  return { id: job.id, hash: job.hash, at: run.at, archivedAt: run.archivedAt };
}

async function changeArchive(jobs, archive, cx) {
  if (archivePending || (!archive && (undoClear?.jobs !== jobs || undoClear.until <= Date.now()))) return;
  archivePending = true;
  changed();
  try {
    const result = await setJobArchive(jobs, archive);
    data.state = result.state;
    if (archive && result.changed.length) {
      const action = { jobs: result.changed, until: Date.now() + CLEAR_UNDO_MS };
      undoClear = action;
      cx.timer.after(CLEAR_UNDO_MS, () => {
        if (undoClear !== action) return;
        undoClear = null;
        changed();
      });
    } else if (!archive) {
      undoClear = null;
    }
  } catch (e) {
    notify({ title: archive ? "Couldn't clear completed jobs" : "Couldn't undo clearing jobs", body: String(e?.message ?? e), level: "error" });
  } finally {
    archivePending = false;
    changed();
  }
}

/** A launched job without a PR is finished once its agent has worked and stopped (or is gone):
 *  that's what a job waiting on it waits for. */
async function trackFinish(id, launched) {
  const activeAt = launched.resumedAt ?? launched.at;
  if (launched.braked || launched.finishedAt || Date.now() - activeAt > timing().watchForMs) return;
  const { agent, status } = jobAgent(launched);
  const changes = {};
  if (agent && agent.address !== launched.terminal) changes.terminal = agent.address;
  if ((status === "working" || status === "done") && !launched.worked) changes.worked = true;
  const worked = launched.worked || changes.worked;
  if (worked && (status === null || status === "idle" || status === "done") &&
    (!launched.resumedAt || Date.now() - launched.resumedAt >= 30_000)) changes.finishedAt = Date.now();
  if (!Object.keys(changes).length) return;
  await patchLaunch(id, launched, (run) => {
    if (!run.braked && run.resumedAt === launched.resumedAt) Object.assign(run, changes);
  });
  if (changes.finishedAt && changes.finishedAt === jobState(id).launched?.finishedAt) await record({ type: "finished", job: id });
}

/** A launched job's PR status, for its row: "PR #12 · round 1/3", "Merged", … */
function prStatus(w) {
  if (!w) return "";
  if (w.phase === "working") return w.goneNoted ? "No agent, no PR" : "Working";
  if (w.phase === "merged") return `Merged #${w.number}`;
  if (w.phase === "closed") return `Closed #${w.number}`;
  if (w.phase === "approved") return `👍 #${w.number} · merge it`;
  if (w.phase === "needs-you") return `Needs you #${w.number}`;
  if (w.phase === "ended") return "Stopped watching";
  return `PR #${w.number}${w.rounds ? ` · round ${w.rounds}/${MAX_ROUNDS}` : ""}`;
}

async function setAfter(job, after) {
  data.state = await updateState((s) => {
    const allocation = allocationFor(job, s);
    if (allocation) allocation.after = after;
  });
  await record({ type: "wait-for", job: job.id, after });
  changed();
}

/** Changes what a waiting job waits for, from the map: its saved allocation's wait when it has
 *  one, else the job file's "after" (an unallocated job has nowhere else to keep it). */
async function changeWaitFor(job, after) {
  if (allocationFor(job, data.state)) return setAfter(job, after);
  await rewriteJob(job, (raw) => { if (after) raw.after = after; else delete raw.after; });
  await record({ type: "wait-for", job: job.id, after });
  await reloadJobs();
  changed();
}

async function setPrMode(job, pr) {
  data.state = await updateState((s) => {
    const allocation = allocationFor(job, s);
    if (allocation) allocation.pr = pr;
  });
  changed();
}

/** Hands work to a sidebar copy, which outlives dialogs. Without one, runs it in this copy and
 *  returns false: the caller then has to stay open until it's done. */
function ask(work, cx) {
  if (workers > 0) {
    queue.push(work);
    changed();
    return true;
  }
  cx.spawn(async () => (work.type === "estimate" ? doEstimate(work) : doLaunch(work)));
  return false;
}

/** Loads data for a dialog opened without a sidebar copy to load it. */
function loadIfNeeded(cx) {
  if (data.loaded || checking()) return;
  cx.spawn(async (cx) => {
    await ensureFolders();
    await reloadJobs();
    await refreshReadings();
    cx.notify();
  });
}

async function saveAllocation(job, route, auto, pr, after) {
  data.state = await updateState((s) => {
    s.jobs[job.id] = { ...(s.jobs[job.id] ?? {}), approval: { at: Date.now(), hash: job.hash, route, auto, pr, after } };
  });
  await record({ type: "approved", job: job.id, route, auto, pr, after });
  changed();
}

/** Turns "launch when there's allowance" on or off for an allocated job. */
async function setAuto(job, auto) {
  data.state = await updateState((s) => {
    const allocation = allocationFor(job, s);
    if (allocation) allocation.auto = auto;
  });
  await record({ type: auto ? "scheduled" : "unscheduled", job: job.id });
  changed();
}

async function setParallel(mode) {
  data.state = await updateState((s) => { s.parallel = mode; });
  await record({ type: "parallel", mode });
  changed();
}

async function setAgentAllocate(on) {
  data.state = await updateState((s) => { s.agentAllocate = on; });
  await record({ type: "agent-allocate", on });
  changed();
}

async function setReserve(kind, pct) {
  data.state = await updateState((s) => { s.reserve = { ...(s.reserve ?? {}), [kind]: pct }; });
  data.judged = judgeAll(data.pools, Date.now(), reserveOf(data.state), minHeadroomOf(data.state));
  await record({ type: "reserve", kind, pct });
  changed();
}

async function setMinHeadroom(points) {
  data.state = await updateState((s) => { s.minHeadroom = points; });
  data.judged = judgeAll(data.pools, Date.now(), reserveOf(data.state), minHeadroomOf(data.state));
  await record({ type: "min-headroom", points });
  changed();
}

async function setTiming(key, ms) {
  data.state = await updateState((s) => { s.timing = { ...(s.timing ?? {}), [key]: ms }; });
  await record({ type: "timing", key, ms });
  changed();
}

async function setPaused(paused) {
  data.state = await updateState((s) => { s.paused = paused; });
  await record({ type: paused ? "paused" : "resumed" });
  changed();
}

function requestLaunch(job, cx, auto = false) {
  return ask({ type: "launch", id: job.id, hash: job.hash, auto }, cx);
}

/** Starts the job now if eligible, or schedules it. Returns false if this view runs it. */
function autoLaunch(job, cx) {
  cx.spawn(async (cx) => {
    await setAuto(job, true);
    if (!dispatching && dueNow().includes(job)) {
      requestLaunch(job, cx, true);
    }
  });
  return true;
}

/** When a red light should change, for people: "in 2h 10m", or "" when unknown. */
const whenOpen = (j) => (j.changesAt && j.changesAt > Date.now() ? `in ${duration(j.changesAt - Date.now())}` : "");

function brakeStatus(launched) {
  const { braked, noBrake, pool } = launched;
  if (!braked) return launched.takenOver ? "Taken over" : noBrake ? "Let it finish" : "";
  if (braked.error && braked.attempts >= 2 && !braked.stopped) return "Braked · couldn't stop";
  if (data.state.paused) return "Braked · Auto paused";
  const reading = data.judged[pool];
  if (noBrake || (reading && reading.light !== "red")) return "Braked · waiting to resume";
  if (!reading || reading.reading === "missing") return "Braked · no reading";
  if (reading.reading === "stale") return "Braked · stale reading";
  const when = whenOpen(reading);
  return when ? `Braked · resumes ${when}` : "Braked · at reserve";
}

async function clearAllocation(job) {
  const id = job.id;
  if (running.launches.has(id) || running.brakes.has(id) || running.allocations.has(id) || running.deletions.has(id)) return;
  running.allocations.add(id);
  changed();
  try {
    data.state = await updateState((s) => {
      if (!allocationFor(job, s)) return;
      delete s.jobs[id].approval;
      delete s.jobs[id].launched;
    });
    await record({ type: "unapproved", job: id });
  } finally {
    running.allocations.delete(id);
    changed();
  }
}

async function removeJob(id) {
  if (running.deletions.has(id) || running.allocations.has(id) || running.launches.has(id) || running.brakes.has(id)) return;
  running.deletions.add(id);
  try {
    await deleteJob(id);
    await record({ type: "deleted", job: id });
    await reloadJobs();
  } finally {
    running.deletions.delete(id);
  }
}

// --- Small pieces ---

const elapsed = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : duration(ms));

/** Text you can select and copy (errors, mostly); a plain div's text can't be selected. */
const selectable = (id, text) => {
  const html = String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
  return TextView.html(id, `<span>${html}</span>`).selectable(true);
};

const dot = (light, size = 8) => div().size(size).flex_none().rounded(size).bg(LIGHT[light] ?? "#888888");

/** "Wait for": Nothing, or one of the jobs it can wait for, newest first so the oldest is the
 *  last chip (marked as such). pick(id or null, cx). */
function waitChips(t, after, options, pick) {
  const sorted = newestFirst(options);
  return h_flex().gap(6).flex_wrap().items_center()
    .child(chip(t, "after-none", "Nothing", !after, (_e, cx) => pick(null, cx)))
    .children(sorted.map((o) => chip(t, `after-${o.id}`, o.title, after === o.id, (_e, cx) => pick(o.id, cx), o.id)))
    .when(sorted.length > 1, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("← oldest")));
}

function button(t, id, text, style, action, disabled = false) {
  const primary = style === "primary";
  const bg = primary ? (disabled ? t.raised : t.solid) : t.raised;
  const fg = primary ? (disabled ? t.dim : t.solid_foreground) : style === "danger" ? t.ansi1 : disabled ? t.dim : t.foreground;
  return h_flex().id(id).h(30).px(12).flex_none().items_center().rounded(7).border_1()
    .border_color(primary && !disabled ? t.solid : t.input).bg(bg).text_color(fg).text_size(12.5).font_medium()
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)))
    .when(disabled, (el) => el.cursor_not_allowed())
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => { cx.stop_propagation(); if (!disabled) action(e, cx); })
    .child(text);
}

function copyJobTitle(job, id) {
  return div().id(id).min_w(0).cursor_pointer().tooltip(`${job.title}\nClick to copy title`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      cx.stop_propagation();
      cx.write_to_clipboard(job.title);
      notify({ title: "Job title copied", level: "info" });
    }).child(job.title);
}

function chip(t, id, text, selected, action, tooltip = null) {
  return h_flex().id(id).h(24).px(8).flex_none().max_w_full().overflow_hidden().items_center().rounded(6).border_1()
    .border_color(selected ? t.accent : t.input).bg(selected ? t.selected : t.background)
    .text_size(12).text_color(selected ? t.foreground : t.muted).cursor_pointer()
    .hover((s) => s.text_color(t.foreground))
    .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
    .on_click((e, cx) => action(e, cx))
    .child(div().min_w(0).truncate().child(text));
}

/** Text in a bordered box at most `maxH` tall that scrolls vertically when it's longer. Not
 *  `overflow_y_scrollbar()` with `max_h`: that squeezes the text to the box's height, so it's
 *  clipped with nothing to scroll. Here the text keeps its height (`flex_none`) inside a plain
 *  scroll area, and a separate bar of the same id is laid over it. */
function scrollText(t, id, text, { maxH, size, color }) {
  return div().relative().rounded(8).border_1().border_color(t.border).bg(t.background)
    .child(div().id(id).max_h(maxH).overflow_y_scroll()
      .child(div().flex_none().p(10).text_size(size).text_color(color).child(selectable(`${id}-sel`, text))))
    .child(Scrollbar.vertical(id).absolute().inset_0());
}

/** A small button on a sidebar row; `on` draws it highlighted (a scheduled Auto). */
function rowButton(t, id, text, enabled, tooltip, action, on = false) {
  return h_flex().id(id).h(22).px(7).flex_none().items_center().rounded(5).text_size(11.5).font_medium()
    .text_color(!enabled ? t.dim : on ? t.accent : t.foreground).bg(on ? t.selected : t.raised)
    .when(on, (el) => el.border_1().border_color(t.accent))
    .when(enabled, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)))
    .tooltip(tooltip)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => { cx.stop_propagation(); if (enabled) action(cx); })
    .child(text);
}

/** What a job's base means, before launch. */
const BASE_TEXT = (base) => base === "remote" ? "the remote's latest default branch (fetched)"
  : base === "local" ? "your checkout's HEAD" : `the latest ${base} (fetched)`;

/** Where a launched job started: "origin/main @ 1a2b3c4". */
const baseText = (base) => (base ? `${base.ref} @ ${String(base.commit).slice(0, 7)}` : "HEAD");

const routeText = (route) => {
  const agent = agentOf(data.catalog, route.agent);
  const model = modelOf(agent, route.model);
  return `${agent?.name ?? route.agent} · ${model?.label ?? route.model} · ${route.effort}`;
};

// --- The dependency map ---

const MAP_STAGES = {
  working: { word: "Working", color: (t) => t.working, tip: "Launched: its agent is at work or its PR is open." },
  waiting: { word: "Queued", color: (t) => t.dim, tip: "Jobs that have yet to launch." },
  done: { word: "Merged / done", color: () => LIGHT.green, tip: "Its PR is merged, its agent finished (no PR), or you marked it finished." },
};

/** The strip at the top of the map area, inside its border and above the scrolling map (px, with
 *  8px padding top and sides): the legend, or the Remove dependency box while a job is dragged. */
const MAP_TOOL_ROW = 46;

/** How far (px) a press on a waiting job's card moves before it's a drag, not a click. */
const MAP_DRAG_PX = 4;

/** The app's zoom: event positions are in window px, the map's in its own. */
const uiZoom = () => Number(settings()?.zoom) || 1;

function currentViewport() {
  try { return globalThis.window?.viewport_size?.() ?? null; } catch { return null; }
}

const overlayWidth = (kind) => dialogWidth(DIALOG_WIDTH[kind], currentViewport(), uiZoom());
const currentMapDialogSize = (map) => mapDialogSize(map, currentViewport(), uiZoom());

/** A map card's second line: where the job is, and in what colour. */
function mapStatus(t, { job, stage }, display) {
  const s = jobState(job.id);
  if (stage === "done") {
    const w = s.launched.pr;
    const text = s.launched.markedFinishedAt ? "Marked finished"
      : w && w.mode !== "off" ? `Merged #${w.number ?? "?"}` : "Finished";
    const at = finishedAt(s);
    return { text: at ? `${text} · ${ago(at)}` : text, color: LIGHT.green };
  }
  if (stage === "working") {
    const brake = brakeStatus(s.launched);
    const w = s.launched.pr;
    if (s.launched.stopped) return { text: `Stopped: ${s.launched.stopped.reason}`, color: LIGHT.yellow };
    if (brake) return { text: brake, color: LIGHT.yellow };
    if (w?.phase === "needs-you") return { text: prStatus(w), color: LIGHT.yellow };
    return { text: w ? prStatus(w) : `Working · ${ago(s.launched.at)}`, color: t.working };
  }
  const { status } = display(job);
  const tip = status.tip === status.text ? status.text : `${status.text}\n${status.tip}`;
  return { text: status.text, tip, color: LIGHT[status.tone] ?? t[status.tone] };
}

// --- The view ---

export default class UsageQueue extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.dialog === "add") return this.initAdd(cx);
    if (p.dialog === "job") return this.initJob(cx);
    if (p.dialog === "map") return loadIfNeeded(cx);
    if (p.dialog === "settings") return this.initSettings(cx);

    if (checking()) return;
    workers++;
    this.worker = true;
    cx.spawn(async (cx) => {
      await ensureFolders();
      if (draft === undefined) draft = await loadDraft();
      await reloadJobs();
      // Job files written by you or an agent show up without a restart.
      cx.spawn(async () => {
        for (;;) {
          try { await watchFolder(paths().jobs); } catch { return; }
          await reloadJobs();
        }
      });
      await refreshReadings();
      cx.notify();
    });
    // Checks allowance as often as Settings says: the timer ticks often, and dispatch goes when due.
    let dispatchedAt = Date.now();
    cx.timer.every(TICK_SLACK_MS, (cx) => {
      if (this.unblockedUntil && Date.now() >= this.unblockedUntil) cx.notify();
      if (Date.now() - dispatchedAt < timing().pollMs - TICK_SLACK_MS / 2) return;
      dispatchedAt = Date.now();
      cx.spawn(dispatch);
    });
    // Launched jobs' PRs: each is checked on GitHub as often as Settings says, 30 s at most (see watchPRs).
    // Then merged jobs' worktrees and branches go (see runCleanups).
    cx.timer.every(30_000, (cx) => cx.spawn(async () => {
      await checkLiveness();
      await watchPRs();
      await runCleanups();
      await sweepLogs();
    }));
    // Dialogs hand their work here so that closing them doesn't cancel it.
    cx.timer.every(1000, (cx) => {
      while (queue.length) {
        const work = queue.shift();
        cx.spawn(async () => (work.type === "estimate" ? doEstimate(work) : doLaunch(work)));
      }
    });
  }

  async close() {
    if (this.worker) workers--;
    // The add form's last keystrokes may not be on disk yet.
    if (this.adding && !this.editing && draft !== undefined) await saveDraft(draft);
  }

  // ---------- Sidebar ----------

  openJob(id) {
    // A fixed share of the window: the middle scrolls, the title and buttons stay put.
    openOverlay({ mod: ID, kind: "dialog", width: overlayWidth("job"), height: 0.85, props: { dialog: "job", id } });
  }

  /** The map dialog, centered, at mapDialogSize. Its props carry that size, so a change to the
   *  map can tell whether the dialog still fits it (see refitMap). */
  openMap(activeChains = true) {
    const size = currentMapDialogSize(dependencyMap(data.jobs, data.state, { activeChains }));
    openOverlay({ mod: ID, kind: "dialog", width: size.w, height: size.h, props: { dialog: "map", size, activeChains } });
  }

  /** After a drop changes the map's shape (a column or row more or fewer), the dialog it's in
   *  opens again at the size that now fits it, as dialogs can't be resized. The new one opens
   *  before this one closes, so the map never leaves the screen. Nothing happens when the size
   *  is the same (both as big as the window allows, say). `p`: this dialog's props. */
  refitMap(p, activeChains = p.activeChains ?? true) {
    if (p.dialog !== "map" || !p.overlay) return;
    const size = currentMapDialogSize(dependencyMap(data.jobs, data.state, { activeChains }));
    if (activeChains === (p.activeChains ?? true) && p.size && size.w === p.size.w && size.h === p.size.h) return;
    openOverlay({ mod: ID, kind: "dialog", width: size.w, height: size.h, props: { dialog: "map", size, activeChains } });
    closeOverlay(p.overlay);
  }

  openSettings() {
    openOverlay({ mod: ID, kind: "dialog", width: overlayWidth("settings"), height: 0.8, props: { dialog: "settings" } });
  }

  /** The add form; with `edit`, the form for that queued job, filled in from its file. */
  openAdd(edit = null) {
    openOverlay({ mod: ID, kind: "dialog", width: overlayWidth("add"), height: 0.85, props: edit ? { dialog: "add", edit } : { dialog: "add" } });
  }

  /** One light per coding agent, each its logo beside a dot, with the pause switch (when there
   *  is one) at the right of the same line. */
  lightsRow(t, pause) {
    const list = lights();
    if (!list.length) {
      return h_flex().px(16).pb(6).gap(8).flex_none().items_center()
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).truncate()
          .child(data.readError || (data.readAt ? "No coding agent readings" : "Reading allowance…"))
          .when(Boolean(data.readError), (el) => el.id("read-error").tooltip(data.readError)))
        .when(Boolean(pause), (el) => el.child(pause));
    }
    return h_flex().id("lights").px(16).pb(6).gap(8).flex_none().items_center()
      .child(h_flex().flex_1().min_w(0).gap(12).items_center().flex_wrap().children(list.map((l) => {
        const tip = [
          `${l.agent.name}: ${LIGHT_WORD[l.judgement.light]}`,
          ...l.pools.map((p) => `${p.name}: ${data.judged[p.id]?.reason ?? ""}`),
          data.readError ? `\n${data.readError}` : "",
        ].filter(Boolean).join("\n");
        return h_flex().id(`light-${l.agent.id}`).gap(5).items_center().tooltip(tip)
          .child(dot(l.judgement.light))
          .child(agentLogo(t, l.agent));
      })))
      .when(Boolean(pause), (el) => el.child(pause));
  }

  jobRow(t, job, { launch, queued }) {
    const s = jobState(job.id);
    const { allocation, wait, judgement: j, busy, status, unblocked } = queued ?? {};
    const waitText = wait ? `Waits for ${wait.job.title}, which ${wait.why}.` : "";
    const cue = unblocked && unblockedText(jobState(unblocked.job.id));
    const detail = Boolean(wait || allocation || unblocked);
    const finished = launch?.group === "completed";
    let right;
    if (allocation && !busy) {
      const red = j.light === "red";
      right = allocation.auto
          ? rowButton(t, `auto-${job.id}`, "Auto on", true, `${status.tip}\nClick to cancel Auto.`,
            (cx) => cx.spawn(async () => setAuto(job, false)), true)
          : h_flex().gap(4).flex_none()
            .child(rowButton(t, `auto-${job.id}`, "Auto", true, data.state.paused
              ? "Schedule this job for when Auto resumes."
              : wait
              ? `Launch by itself once ${wait.job.title} is finished and there's allowance. ${waitText}`
              : red ? `Launch by itself when there's allowance. Now: ${j.reason}`
                : `There's allowance now, so this launches now, like Launch now (${LIGHT_WORD[j.light]}: ${j.reason}).`,
            (cx) => autoLaunch(job, cx)))
            .when(!wait, (el) => el.child(rowButton(t, `launch-${job.id}`, "Launch now", !red,
              red ? `Not yet: ${j.reason}`
                : `Start now, even if another job is using the same agent (ignores Auto's one-job-per-agent limit). ${LIGHT_WORD[j.light]}: ${j.reason}`,
              (cx) => requestLaunch(job, cx))));
    } else if (launch) {
      const w = s.launched?.pr;
      const problems = problemsOf(s, finished);
      const error = problems.length ? problems.map((p) => `${p.message}${p.count > 1 ? ` (×${p.count})` : ""}`).join("\n")
        : s.launched.braked?.error ?? w?.error;
      right = h_flex().flex_none().gap(6).items_center()
        .when(Boolean(error), (el) => el.child(div().id(`warn-${job.id}`).text_size(11).text_color(t.muted)
          .tooltip(error).child("⚠")))
        .child(div().text_size(11.5).text_color(launch.group === "needsYou" ? t.foreground : t.muted)
          .when(launch.group === "needsYou", (el) => el.font_medium()).child(launch.text))
        .when(Boolean(launch.prUrl), (el) => el.child(rowButton(t, `open-pr-${job.id}`, "Open PR", true, launch.prUrl,
          (cx) => cx.spawn(async () => exec("open", [launch.prUrl])))))
        .when(finished, (el) => {
          const target = archiveTarget(job, s.launched);
          return el.child(rowButton(t, `clear-${job.id}`, "Clear", !archivePending,
            "Clear this completed job from the sidebar",
            (cx) => cx.spawn((cx) => changeArchive([target], true, cx))));
        });
    } else if (!detail || (!allocation && wait && !busy)) {
      right = div().flex_none().text_size(11.5).text_color(t.dim).child(wait ? "Needs allocation" : status.text);
    }
    const light = j ?? (!launch && jobLight(job));
    const tip = launch
      ? [job.title, launch.at == null ? launch.text : `${launch.text} · ${ago(launch.at)}`,
        routeText(s.launched.route), `${s.launched.branch} from ${baseText(s.launched.base)}`,
        !finished ? brakeStatus(s.launched) : "", s.launched.stopped?.reason,
        s.launched.braked?.reason, s.launched.pr?.error].filter(Boolean).join("\n")
      : [job.title, status.text, status.tip !== status.text && status.tip,
        allocation && routeText(allocation.route), `${LIGHT_WORD[light.light]}: ${light.reason}`, cue && `${cue} (${unblocked.job.title})`]
        .filter(Boolean).join("\n");
    const firstLine = h_flex().h(28).w_full().gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(12.5)
        .text_color(finished ? t.muted : t.foreground).child(job.title))
      .when(!launch && problemsOf(s).length > 0, (el) => el.child(div().id(`warn-${job.id}`).text_size(11).text_color(t.muted)
        .tooltip(problemsOf(s).map((p) => p.message).join("\n")).child("⚠")))
      .when(Boolean(right), (el) => el.child(right));
    return v_flex().id(`job-${launch ? "launched" : "queued"}-${job.id}`).px(8).flex_none().rounded(7)
      .cursor_pointer().hover((st) => st.bg(t.hover)).tooltip(tip)
      .on_click(() => this.openJob(job.id))
      .child(firstLine)
      .when(detail, (el) => el.child(div().id(`queue-status-${job.id}`).pb(4).min_w(0).truncate()
        .text_size(11.5).text_color(LIGHT[status.tone] ?? t[status.tone]).child(status.text)))
      .when(Boolean(cue), (el) => el.child(div().id(`unblocked-${job.id}`).pb(4).min_w(0).truncate()
        .text_size(11.5).text_color(t.accent).tooltip(`${cue} (${unblocked.job.title})`).child(cue)));
  }

  renderSidebar(t) {
    const lists = classify(data.jobs, data.state);
    const header = h_flex().h(34).pl(16).pr(8).flex_none().items_center().gap(2)
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.dim).child("Usage Queue"))
      .when(data.jobs.length > 0, (el) => el.child(div().id("open-map").size(24).flex_none().flex().items_center().justify_center()
        .rounded(6).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Dependency map: what's working, what's waiting, and what's merged").on_click(() => this.openMap())
        .child(svg("mods/usage-queue/map.svg").size(14))))
      .child(div().id("open-settings").size(24).flex_none().flex().items_center().justify_center().rounded(6)
        .text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Settings: pause Auto, how many jobs run at once, the reserve").on_click(() => this.openSettings())
        .child(svg("mods/workspace-chrome/settings.svg").size(14)))
      .child(div().id("add-job").size(24).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(draft ? "Add a job (continue your draft)" : "Add a job").on_click(() => this.openAdd())
          .child(svg("mods/workspace-chrome/plus.svg").size(14)));

    const rows = [];
    const groups = { needsYou: [], running: [], pending: [], completed: [] };
    for (const job of lists.launched) {
      const entry = jobState(job.id);
      const launch = sidebarLaunch(entry, (run) => running.reviews.has(job.id) ? "working" : jobAgent(run).status);
      if (launch.group !== "archived") groups[launch.group].push({ job, launch, run: entry.launched });
    }
    const heading = (id, label) => div().id(`${id}-head`).px(8).pt(4).pb(2).flex_none()
      .truncate().text_size(11).font_medium().text_color(t.muted).child(label);
    for (const [group, label] of [["needsYou", "Needs you"], ["running", "Running"], ["pending", "On hold"]]) {
      const jobs = groups[group];
      if (!jobs.length) continue;
      rows.push(heading(group, group === "needsYou" ? `${label} (${jobs.length})` : label));
      for (const { job, launch } of jobs) rows.push(this.jobRow(t, job, { launch }));
    }

    // Jobs without blockers keep the queue's order. Show the newest dependency waits first.
    const queued = [], waiting = new Map();
    const display = queueDisplay();
    this.unblockedUntil = null;
    for (const job of lists.queued) {
      const current = display(job);
      if (current.unblocked && (!this.unblockedUntil || current.unblocked.until < this.unblockedUntil)) {
        this.unblockedUntil = current.unblocked.until;
      }
      if (current.wait) waiting.set(job, current);
      else queued.push(this.jobRow(t, job, { queued: current }));
    }
    if (queued.length) rows.push(heading("queued", "Queued"), ...queued);
    const showPause = hasScheduled() || lists.launched.some((job) => jobState(job.id).launched.braked && canBrake(jobState(job.id)));
    const pause = () => div().id("pause").flex_none().text_size(11).cursor_pointer()
      .text_color(data.state.paused ? LIGHT.yellow : t.dim).hover((st) => st.text_color(t.foreground))
      .tooltip(data.state.paused ? "Auto launches and resumes are paused. Click to continue." : "Pause Auto launches and resumes")
      .on_click((_e, cx) => cx.spawn(async () => setPaused(!data.state.paused)))
      .child(data.state.paused ? "Paused · resume" : "Pause auto");
    if (waiting.size) {
      rows.push(heading("waiting", "Waiting for another job"));
      for (const job of newestFirst([...waiting.keys()])) rows.push(this.jobRow(t, job, { queued: waiting.get(job) }));
    }
    for (const p of data.problems) {
      rows.push(div().id(`problem-${p.id}`).h(24).px(8).flex_none().truncate().text_size(12).text_color(t.muted)
        .tooltip(`jobs/${p.id}.json: ${p.error}`).child(`${p.id}.json: ${p.error}`));
    }
    const undo = undoClear?.until > Date.now() ? undoClear.jobs : null;
    if (!rows.length && !groups.completed.length && !undo) rows.push(div().id("empty").px(8).py(4).text_size(12).text_color(t.dim)
      .child(data.loaded ? "Queue is empty. Click + to add a job." : "Loading…"));
    if (groups.completed.length) {
      const targets = groups.completed.map(({ job, run }) => archiveTarget(job, run));
      rows.push(h_flex().pr(8).gap(4).flex_none().items_center()
        .child(h_flex().id("completed-disclosure").h(26).px(8).gap(5).min_w(0).flex_1().items_center()
          .rounded(7).text_size(11).font_medium().text_color(t.muted).cursor_pointer()
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.showCompleted = !this.showCompleted; cx.notify(); })
          .child(div().flex_none().child(this.showCompleted ? "▾" : "▸"))
          .child(div().min_w(0).truncate().child(`Recently completed (${targets.length})`)))
        .child(rowButton(t, "clear-completed", "Clear completed", !archivePending,
          "Clear all recently completed jobs from the sidebar",
          (cx) => cx.spawn((cx) => changeArchive(targets, true, cx)))));
      if (this.showCompleted) {
        for (const { job, launch } of completionOrder(groups.completed)) rows.push(this.jobRow(t, job, { launch }));
      }
    }
    if (undo) {
      rows.push(h_flex().id("clear-feedback").h(26).px(8).gap(6).flex_none().items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted)
          .child(`Cleared ${undo.length} ${undo.length === 1 ? "job" : "jobs"}`))
        .child(rowButton(t, "undo-clear", "Undo", !archivePending, "Bring back the jobs just cleared",
          (cx) => cx.spawn((cx) => changeArchive(undo, false, cx)))));
    }
    return v_flex().id("root")
      .size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border).text_size(13)
      .child(header)
      .child(this.lightsRow(t, showPause ? pause() : null))
      .children(staleModelWarnings().map((text, i) => div().id(`stale-models-${i}`).px(16).pb(6).flex_none().w_full().min_w(0).truncate()
        .text_size(11.5).text_color(LIGHT.yellow).tooltip(`${text}. The queue keeps using the last list it read.`).child(text)))
      .child(v_flex().id("rows").flex_1().min_h(0).px(8).pb(8).overflow_y_scrollbar().children(rows));
  }

  // ---------- Dependency map ----------

  /** One job on the map: a card with a stripe in its stage's colour, its title and where it is.
   *  A waiting job's card can be dragged onto another job (see renderMap). `look`: `ghost` for
   *  the copy that follows the pointer, `faded` for the card being dragged and jobs it can't
   *  wait for, `target` for the job it would wait for if dropped now. */
  mapNode(t, node, x, y, display, look = {}) {
    const { job, stage } = node;
    const { text, tip = text, color } = mapStatus(t, node, display);
    const movable = stage === "waiting";
    const card = h_flex().id(`${look.ghost ? "map-ghost" : "map"}-${job.id}`).absolute().left(x).top(y).w(MAP.w).h(MAP.h)
      .rounded(8).border_1().overflow_hidden()
      .border_color(look.ghost || look.target ? t.accent : stage === "working" ? t.working : t.border)
      .bg(look.target ? t.selected : t.background)
      .child(div().w(3).h_full().flex_none().bg(MAP_STAGES[stage].color(t)))
      .child(v_flex().flex_1().min_w(0).px(10).gap(2).justify_center()
        .child(div().min_w(0).truncate().text_size(12.5).text_color(stage === "done" ? t.muted : t.foreground).child(job.title))
        .child(div().min_w(0).truncate().text_size(11).text_color(color).child(text)));
    if (look.ghost) return card.opacity(0.92).shadow_lg();
    return card.when(look.faded, (el) => el.opacity(0.35))
      .cursor_pointer().hover((s) => s.bg(look.target ? t.selected : t.hover))
      .tooltip(`${job.title}\n${tip}\nClick to open.${movable ? " Drag onto a job to wait for it, or onto Remove dependency to wait for nothing." : ""}`)
      // A drag ends with a release, which can also count as a click on the card it started on.
      .on_click(() => { if (!this.mapDragged()) this.openJob(job.id); })
      .when(movable, (el) => el.on_mouse_down("left", (e) => {
        const zoom = uiZoom();
        const grab = e.local_position ? { x: e.local_position.x / zoom, y: e.local_position.y / zoom } : { x: MAP.w / 2, y: MAP.h / 2 };
        this.drag = { id: job.id, start: e.position, grab, at: null, moved: false };
      }));
  }

  /** Whether the pointer is dragging a card, or just dropped one. */
  mapDragged() {
    return Boolean(this.drag?.moved) || Date.now() - (this.droppedAt ?? 0) < 400;
  }

  /** Arrows, each { a, b, kind } from the job waiting (a, its card's top left) to the job it
   *  waits for (b), with the head at b: from the bottom of one down to the top of the other.
   *  Kinds: "open" dashed while the job waited for is unfinished, "met" solid green once it is,
   *  "preview" the wait a drop would set. */
  mapEdges(t, edges) {
    const paint = globalThis.window?.paint_path;
    if (typeof paint !== "function" || typeof PathBuilder?.stroke !== "function" || !edges.length) return [];
    const els = [];
    for (const kind of ["open", "met", "preview"]) {
      const own = edges.filter((e) => e.kind === kind);
      if (!own.length) continue;
      let line = PathBuilder.stroke(kind === "preview" ? 2 : 1.5);
      if (kind !== "met") line = line.dash_array([4, 3]);
      let heads = PathBuilder.fill();
      for (const { a, b } of own) {
        const x1 = a.x + MAP.w / 2, x2 = b.x + MAP.w / 2;
        // Normally the job waited for is lower down; a dependency set after launch can point up.
        const down = b.y > a.y;
        const y1 = down ? a.y + MAP.h : a.y, tip = down ? b.y : b.y + MAP.h;
        const y2 = down ? tip - 7 : tip + 7, bend = (down ? 1 : -1) * MAP.rowGap / 2;
        line = line.move_to(x1, y1).cubic_bezier_to(x2, y2, x1, y1 + bend, x2, y2 - bend);
        heads = heads.add_polygon([[x2, tip], [x2 - 4, y2], [x2 + 4, y2]], true);
      }
      const color = kind === "met" ? LIGHT.green : kind === "preview" ? t.accent : t.dim;
      els.push(globalThis.window.paint_path(line.build(), color).absolute().inset_0());
      els.push(globalThis.window.paint_path(heads.build(), color).absolute().inset_0());
    }
    return els;
  }

  /** Drops a dragged job: on a job (targetId), it waits for that one (moving past it, when that
   *  job waited for it: see mapDrop); on the Remove dependency box (null), for nothing. */
  dropOnMap(cx, d, targetId) {
    const job = data.jobs.find((j) => j.id === d.id);
    if (!job) return;
    const change = mapDrop(job, targetId, data.jobs, data.state);
    if (!change) return;
    if (change.refused) { this.mapNote = { text: change.refused, color: LIGHT.yellow }; return; }
    this.mapNote = null;
    // Read now: after the awaits below, this copy's props may not be the ones in reach.
    const p = props() ?? {};
    cx.spawn(async (cx) => {
      // Jobs are looked up again: an unallocated job's file has a new hash once rewritten.
      const fresh = (id) => data.jobs.find((j) => j.id === id);
      try {
        // The job that waited for it first, so there's never a loop between the two writes.
        if (change.moved) await changeWaitFor(fresh(change.moved.job.id), change.moved.after);
        await changeWaitFor(fresh(job.id), change.after);
      } catch (e) {
        this.mapNote = { text: `Couldn't change what ${job.title} waits for: ${e?.message ?? e}`, color: LIGHT.red };
        return cx.notify();
      }
      cx.notify();
      this.refitMap(p);
    });
  }

  renderMap(t) {
    const p = props();
    const activeChains = p.activeChains ?? true;
    const map = dependencyMap(data.jobs, data.state, { activeChains });
    const display = queueDisplay();
    const { x, y, width, height } = mapGeometry(map);
    const spotOf = new Map(map.nodes.map((n) => [n.job.id, { x: x(n.col), y: y(n.row) }]));
    const hit = (at) => map.nodes.find((n) => {
      const s = spotOf.get(n.job.id);
      return at.x >= s.x && at.x <= s.x + MAP.w && at.y >= s.y && at.y <= s.y + MAP.h;
    });
    const inside = (at) => at.x >= 0 && at.y >= 0 && at.x <= width && at.y <= height;

    // A drag under way: the card it started on, what's under the pointer (a job's node, null for
    // the Remove dependency box, undefined for anywhere else: a drop there changes nothing), and
    // what a drop there does.
    const d = this.drag?.moved && this.drag.at ? this.drag : null;
    const dragged = d ? map.nodes.find((n) => n.job.id === d.id) : null;
    const over = !dragged ? undefined : d.clear ? null : inside(d.at) ? hit(d.at) : undefined;
    const verdict = over === undefined ? null : mapDrop(dragged.job, over?.job.id ?? null, data.jobs, data.state);
    const refused = dragged
      ? new Set(map.nodes.filter((n) => mapDrop(dragged.job, n.job.id, data.jobs, data.state)?.refused).map((n) => n.job.id))
      : null;
    const ghost = dragged && {
      x: Math.max(0, Math.min(width - MAP.w, d.at.x - d.grab.x)),
      y: Math.max(0, Math.min(height - MAP.h, d.at.y - d.grab.y)),
    };

    // The legend and the Remove dependency box take turns in the map area's top strip, of fixed
    // height, so the map doesn't shift when a drag starts.
    const legend = h_flex().size_full().px(8).gap(14).items_center().overflow_hidden().children(Object.entries(MAP_STAGES).map(([stage, s]) =>
      h_flex().id(`legend-${stage}`).flex_none().gap(6).items_center().tooltip(s.tip)
        .child(div().w(10).h(10).rounded(3).bg(s.color(t)))
        .child(div().text_size(11.5).text_color(t.muted).child(`${s.word} · ${map.counts[stage]}`))))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child("dashed: still waits · green: cleared"));
    // Each band: its name in the gutter beside its top row, and a line above it.
    const bands = map.bands.flatMap((b, i) => {
      const top = y(b.to);
      const s = MAP_STAGES[b.stage];
      const els = [v_flex().id(`band-${b.stage}`).absolute().left(MAP.pad).top(top).w(MAP.gutter - 8).h(MAP.h).justify_center()
        .tooltip(s.tip)
        .child(div().text_size(11.5).font_medium().text_color(s.color(t)).child(s.word))];
      if (i < map.bands.length - 1) {
        els.push(div().absolute().left(MAP.pad).top(top - MAP.rowGap / 2).w(width - MAP.pad * 2).h(1).bg(t.border));
      }
      return els;
    });

    // While a drop would change waits (the dragged job's, and the job's it moves past), their old
    // arrows go and the new ones show.
    const changing = verdict && "after" in verdict;
    const moved = changing ? verdict.moved : null;
    const edges = map.edges.filter((e) => !(changing && (e.to === dragged.job.id || e.to === moved?.job.id)))
      .map((e) => ({ a: spotOf.get(e.to), b: spotOf.get(e.from), kind: e.met ? "met" : "open" }));
    const preview = [
      ...(changing && verdict.after ? [{ a: ghost, b: spotOf.get(verdict.after), kind: "preview" }] : []),
      ...(moved?.after && spotOf.has(moved.after) ? [{ a: spotOf.get(moved.job.id), b: spotOf.get(moved.after), kind: "preview" }] : []),
    ];

    const canvas = map.nodes.length
      ? div().id("map-canvas").relative().flex_none().w(width).h(height)
        .children(bands)
        .children(this.mapEdges(t, edges))
        .children(map.nodes.map((n) => this.mapNode(t, n, x(n.col), y(n.row), display, !dragged ? {} : {
          faded: n === dragged || refused.has(n.job.id),
          target: changing && verdict.after === n.job.id,
        })))
        .children(this.mapEdges(t, preview))
        .when(dragged, (el) => el.child(this.mapNode(t, dragged, ghost.x, ghost.y, display, { ghost: true })))
        .on_window_mouse_move((e, cx) => {
          const drag = this.drag;
          if (!drag) return;
          // Released outside the window, where no release reaches us.
          if (e.pressed_button !== "left") { this.drag = null; return cx.notify(); }
          const zoom = uiZoom();
          drag.at = { x: e.local_position.x / zoom, y: e.local_position.y / zoom };
          if (!drag.moved && Math.hypot(e.position.x - drag.start.x, e.position.y - drag.start.y) < MAP_DRAG_PX * zoom) return;
          if (!drag.moved) this.mapNote = null;
          drag.moved = true;
          cx.notify();
        })
        .on_window_mouse_up("left", (e, cx) => {
          const drag = this.drag;
          this.drag = null;
          if (!drag?.moved) return;
          this.droppedAt = Date.now();
          const zoom = uiZoom();
          const at = e.local_position ? { x: e.local_position.x / zoom, y: e.local_position.y / zoom } : drag.at;
          const target = drag.clear ? null : at && inside(at) ? hit(at)?.job.id : undefined;
          if (target !== undefined) this.dropOnMap(cx, drag, target);
          cx.notify();
        })
      : div().p(MAP.pad).text_size(12).text_color(t.dim).child(!data.loaded ? "Loading…"
        : data.jobs.length ? "No active dependency chains. Open All jobs to connect jobs." : "No jobs yet. Click + to add one.");

    // The line under the title: how to use the map, or what a drop would do now.
    const title = dragged?.job.title;
    const waits = dragged ? waitFor(dragged.job, data.state) : null;
    const hint = !dragged
      ? this.mapNote ?? { text: "Click a job to open it. Drag a queued job onto another to change its prerequisite, or onto Remove dependency to clear it. Drop onto a follow-up to reorder the chain.", color: t.dim }
      : over === undefined ? { text: `Drop ${title} on a job to make it wait for that one${waits ? ", or on Remove dependency at the top of the map to make it wait for nothing" : ""}. Anywhere else, nothing changes.`, color: t.dim }
      : verdict?.refused ? { text: verdict.refused, color: LIGHT.yellow }
      : over === null && !verdict ? { text: `${title} doesn't wait for anything: there's no dependency to remove.`, color: t.dim }
      : !verdict ? { text: `Release to leave ${title} as it is.`, color: t.dim }
      : { text: verdict.after ? `Release: ${title} waits for ${over.job.title}.` : `Release: ${title} waits for nothing.`, color: t.accent };
    if (moved) {
      const then = moved.after ? data.jobs.find((j) => j.id === moved.after)?.title ?? moved.after : "nothing";
      hint.text += ` ${moved.job.title}, which waited for ${title}, waits for ${then} instead.`;
    }
    return v_flex().id("map-dialog").size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).text_size(15).font_semibold().child("Dependency map"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(4).min_h(36).text_size(11.5).text_color(hint.color).child(selectable("map-hint", hint.text)))
      .child(v_flex().id("map-area").mt(12).flex_1().min_h(0).rounded(8).border_1().border_color(t.border).bg(t.canvas)
        .overflow_hidden()
        .child(div().flex_none().h(MAP_TOOL_ROW).pt(8).px(8)
          .child(dragged ? this.removeDependencyBox(t, dragged.job, waits, over === null) : legend))
        // One area scrolls both ways, so both bars sit on its edges in view; nested areas put
        // the horizontal bar at the foot of the map, out of sight until scrolled down to.
        .child(div().flex_1().min_h(0).relative()
          .child(div().id("map-scroll").size_full().overflow_scroll().child(canvas))
          .child(Scrollbar.new("map-scroll").mode("always").absolute().inset_0())))
      .child(h_flex().pt(12).gap(6).items_center()
        .child(chip(t, "map-active-chains", "Active chains", activeChains, () => this.refitMap(p, true), "Show active dependency chains and their prerequisites."))
        .child(chip(t, "map-all-jobs", `All jobs (${data.jobs.length})`, !activeChains, () => this.refitMap(p, false),
          "Show the full queue, including independent jobs you can drag onto or connect."))
        .child(div().flex_1())
        .child(button(t, "close", "Close", "secondary", () => closeOverlay(p.overlay))));
  }

  /** While a job is dragged on the map: a dashed box to drop it on so it waits for nothing.
   *  In the map area's top strip, in the legend's place, so it's beside the waiting jobs at the
   *  top and in view however far the map is scrolled; it follows the pointer itself, as the map's own drop
   *  handler only knows where the pointer is on the map. */
  removeDependencyBox(t, job, waits, over) {
    const on = over && waits;
    return h_flex().id("map-remove-dependency").w_full().h_full().px(12).gap(8).items_center().justify_center()
      .rounded(6).border_1().border_dashed().border_color(on ? t.accent : t.dim).when(on, (el) => el.bg(t.selected))
      .when(!waits, (el) => el.opacity(0.5))
      .child(div().flex_none().text_size(12).font_medium().text_color(on ? t.accent : t.foreground).child("✕ Remove dependency"))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim)
        .child(waits ? `drop here: ${job.title} waits for nothing` : `${job.title} doesn't wait for anything`))
      .on_window_mouse_move((e, cx) => {
        const drag = this.drag;
        if (!drag) return;
        const l = e.local_position, b = e.bounds;
        const inBox = Boolean(b) && l.x >= 0 && l.y >= 0 && l.x <= b.width && l.y <= b.height;
        if (inBox !== Boolean(drag.clear)) { drag.clear = inBox; cx.notify(); }
      });
  }

  // ---------- Settings ----------

  initSettings(cx) {
    loadIfNeeded(cx);
    this.reviewerInput = InputState.new({ value: trustedReviewersOf(data.state).join(", "), placeholder: "Comma-separated GitHub logins" });
    this.reviewersReady = data.loaded || checking();
    if (!this.reviewersReady) {
      cx.spawn(async (cx) => {
        this.reviewerInput.set_value(trustedReviewersOf(await loadState()).join(", "));
        this.reviewersReady = true;
        cx.notify();
      });
    }
    if (!checking()) this.readRateLimit(cx);
  }

  saveTrustedReviewers(cx) {
    if (this.savingReviewers) return;
    const trustedReviewers = trustedReviewersOf({ trustedReviewers: this.reviewerInput.value().split(",") });
    this.savingReviewers = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        data.state = await updateState((s) => { s.trustedReviewers = trustedReviewers; });
        changed();
        notify({ title: "Trusted reviewers saved", level: "info" });
      } catch (e) {
        notify({ title: "Couldn't save trusted reviewers", body: String(e?.message ?? e), level: "warning" });
      } finally {
        this.savingReviewers = false;
        cx.notify();
      }
    });
  }

  /** Your GitHub limits as they stand (asking is free). */
  readRateLimit(cx) {
    this.rate = { reading: true };
    cx.spawn(async (cx) => {
      try { this.rate = await rateLimit(); } catch (e) { this.rate = { error: String(e?.message ?? e) }; }
      cx.notify();
    });
  }

  /** The GitHub section: what the queue's checks cost an hour now and with every queued PR job
   *  open, against your limits, and those limits as they stand. */
  githubSection(t) {
    const live = this.rate?.rest ? this.rate : null;
    const limit = live ? { rest: live.rest.limit, graphql: live.graphql.limit } : GITHUB_LIMIT;
    const g = githubLoad(data.jobs, data.state, timing(), limit);
    const pct = (load) => Math.max(load.rest / limit.rest, load.graphql / limit.graphql) * 100;
    const tone = (load) => (pct(load) >= 100 ? LIGHT.red : pct(load) >= 50 ? LIGHT.yellow : t.muted);
    const line = (load) => `about ${thousands(load.rest)} REST and ${thousands(load.graphql)} GraphQL calls an hour (${Math.round(pct(load))}% of your limit)`;
    const c = g.counts;
    const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    const inFlight = [plural(c.openPR, "open PR"), plural(c.awaitingPR, "job waiting for its PR", "jobs waiting for their PRs"),
      plural(c.stoppedPR, "stopped PR"), plural(c.cleanup, "cleanup")].join(", ");
    const rows = [
      div().text_size(12).text_color(t.muted).child(`Watching now: ${inFlight}.`),
      div().pt(2).text_size(12).text_color(tone(g.now)).child(`That's ${line(g.now)}.`),
    ];
    if (c.queuedPR) {
      rows.push(div().pt(6).text_size(12).text_color(tone(g.possible))
        .child(`With the ${plural(c.queuedPR, "queued job")} set to open a PR open too: ${line(g.possible)}.`));
    }
    rows.push(div().pt(6).text_size(11.5).text_color(t.dim).child(
      `Each open PR costs about ${thousands(g.perOpenPR.rest)} REST and ${thousands(g.perOpenPR.graphql)} GraphQL calls an hour, checked every ${shortDuration(timing().prPollMs)}: `
      + `about ${g.maxOpenPRs} open at once would use your whole REST limit. Check open PRs less often to watch more.`));
    const reset = (r) => duration(Math.max(0, r.reset * 1000 - Date.now()));
    rows.push(h_flex().pt(8).gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(this.rate?.error ? LIGHT.yellow : t.dim).child(
        this.rate?.reading ? "Reading your GitHub limits…"
          : this.rate?.error ? `Couldn't read your GitHub limits: ${this.rate.error}`
          : live ? `GitHub now: ${thousands(live.rest.remaining)} of ${thousands(live.rest.limit)} REST left (resets in ${reset(live.rest)}), `
            + `${thousands(live.graphql.remaining)} of ${thousands(live.graphql.limit)} GraphQL (resets in ${reset(live.graphql)}). `
            + "Shared with everything using your gh sign-in, the agents included."
          : ""))
      .child(chip(t, "rate-refresh", "Check again", false, (_e, cx) => this.readRateLimit(cx), "Read your limits from GitHub again (free)")));
    return rows;
  }

  renderSettings(t) {
    const p = props();
    const set = (fn) => (_e, cx) => cx.spawn(async () => { await fn(); cx.notify(); });
    const note = (text) => div().pt(6).text_size(11.5).text_color(t.dim).child(text);
    const mode = parallelOf(data.state);
    const reserve = reserveOf(data.state);
    const reserveRow = (kind, label) => h_flex().pt(4).gap(6).items_center().flex_wrap()
      .child(div().w(110).flex_none().text_size(12).text_color(t.muted).child(label))
      .children(RESERVE_CHOICES[kind].map((pct) => chip(t, `reserve-${kind}-${pct}`, `${pct}%`, reserve[kind] === pct,
        set(() => setReserve(kind, pct)), pct === RESERVE[kind] ? "The default" : null)));
    const body = [
      this.section(t, "Auto launches"),
      h_flex().gap(6).flex_wrap().items_center()
        .child(chip(t, "auto-on", "On", !data.state.paused, set(() => setPaused(false))))
        .child(chip(t, "auto-paused", "Paused", Boolean(data.state.paused), set(() => setPaused(true)))),
      note("Paused stops Auto launches, and resumes after a brake. Launch now still works."),

      this.section(t, "How many Auto jobs run at once"),
      h_flex().gap(6).flex_wrap().items_center().children(Object.entries(PARALLEL).map(([m, { label, text }]) =>
        chip(t, `parallel-${m}`, label, mode === m, set(() => setParallel(m)), `Auto launches ${text}.`))),
      note(mode === "model"
        ? "More aggressive: a Sonnet and an Opus job can run at once, and on one subscription they draw on the same allowance. The reserve still holds, but the brake can overshoot it further with more agents working."
        : "Careful: one job per coding agent at a time. The next Auto job for that agent launches once the running one stops working."),
      note(`Launch now isn't limited, and Auto launches on one subscription are at least ${duration(timing().settleMs)} apart (see Timing).`),

      this.section(t, "Let agents allocate jobs"),
      h_flex().gap(6).flex_wrap().items_center()
        .child(chip(t, "agent-allocate-on", "On", Boolean(data.state.agentAllocate), set(() => setAgentAllocate(true))))
        .child(chip(t, "agent-allocate-off", "Off", !data.state.agentAllocate, set(() => setAgentAllocate(false)))),
      note("On: a job an agent adds with --allocate is allocated as its file says (agent, model, effort, Auto, PR mode). You can still change or cancel it before it launches."),
      note("Off: it shows as Needs allocation, with its model and effort prefilled."),

      this.section(t, "Reserve"),
      reserveRow("5h", "5-hour window"),
      reserveRow("weekly", "Weekly window"),
      note("Allowance the queue never spends, so your own work keeps priority. At or below it the light is red: nothing launches, and running jobs are braked. Lower is more aggressive."),

      div().pt(10).text_size(12).text_color(t.muted).child("Minimum room above reserve"),
      h_flex().pt(4).gap(6).items_center().flex_wrap().children(MIN_HEADROOM_CHOICES.map((points) =>
        chip(t, `min-headroom-${points}`, `${points} points`, minHeadroomOf(data.state) === points,
          set(() => setMinHeadroom(points)), points === MIN_HEADROOM ? "The default" : null))),
      note("Auto launches only when every window has at least this many points above its reserve. 0 launches right up to the reserve; running jobs still brake at it."),

      this.section(t, "Timing"),
      ...Object.entries(TIMING).flatMap(([key, { label, text, def, choices }]) => [
        div().pt(10).text_size(12).text_color(t.muted).child(label),
        h_flex().pt(4).gap(6).items_center().flex_wrap().children(choices.map((ms) =>
          chip(t, `timing-${key}-${ms}`, shortDuration(ms), timing()[key] === ms, set(() => setTiming(key, ms)),
            ms === def ? "The default" : null))),
        div().pt(4).text_size(11.5).text_color(t.dim).child(text),
      ]),
      note("Changes apply from the next check."),

      this.section(t, "Trusted reviewers"),
      note("Only these GitHub accounts can approve a job's PR or send review feedback to its agent. Your own 👍 also counts."),
      this.reviewersReady ? h_flex().pt(6).gap(8).items_center()
        .child(div().flex_1().min_w(0).child(Input.new(this.reviewerInput).w_full().h(30).px(8).rounded(7)
          .border_1().border_color(t.input).bg(t.background)))
        .child(button(t, "save-reviewers", "Save", "secondary", (_e, cx) => this.saveTrustedReviewers(cx), this.savingReviewers))
        : note("Loading trusted reviewers…"),
      note("Separate logins with commas. Leave the list empty to accept only your own 👍 and send no feedback."),

      this.section(t, "GitHub"),
      ...this.githubSection(t),

      this.section(t, "Files"),
      h_flex().gap(6).flex_wrap().items_center()
        .child(chip(t, "open-folder", "Open data folder", false, set(() => exec("open", [paths().base])), paths().base)),
      note("Job files (jobs/), state.json, history, and catalog.json, where you can change the agents and models (see the README)."),
    ];
    return v_flex().id("settings-dialog").size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).text_size(15).font_semibold().child("Usage Queue settings"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(v_flex().id("settings-body").flex_1().min_h(0).pr(12).overflow_y_scrollbar()
        .child(v_flex().flex_none().w_full().children(body)))
      .child(h_flex().pt(12).child(div().flex_1()).child(button(t, "close", "Close", "secondary", () => closeOverlay(p.overlay))));
  }

  // ---------- Job dialog ----------

  initJob(cx) {
    loadIfNeeded(cx);
    // The elapsed time while this job's estimate runs: redraw once a second, only then.
    if (!checking()) {
      cx.timer.every(1000, (cx) => {
        const est = running.estimates.get(props()?.id);
        if (est && !est.failed) cx.notify();
      });
    }
  }

  togglePrompt(job, cx) {
    this.show = this.show === "prompt" ? null : "prompt";
    if (this.show === "prompt" && !currentVersion(job, lastRuns.get(job.id))?.prompt && !this.preview) {
      this.preview = "Reading the repository…";
      cx.spawn(async (cx) => {
        const preview = await buildEstimatePrompt(job, data.catalog, lightLines());
        if (this.editHash === job.hash) this.preview = preview;
        cx.notify();
      });
    }
    cx.notify();
  }

  textBox(t, id, text) {
    return scrollText(t, id, text || "(empty)", { maxH: 220, size: 11.5, color: t.muted }).mt(8);
  }

  currentRoute(job) {
    const s = jobState(job.id);
    const route = this.route
      ?? (currentVersion(job, s.estimate) ? s.proposal : null)
      ?? pinnedRoute(data.catalog, job)
      ?? proposeRoute(data.catalog, { routes: routeOptions(data.catalog, job, null), recommended: null }, data.pools, data.judged, job.permissions)
      ?? routeOptions(data.catalog, job, null)[0];
    return route && { ...route, size: this.size ?? route.size ?? "m" };
  }

  /** The dependency selected in the dialog, or the one from the file. */
  draftAfter(job) {
    const after = this.after === undefined ? job.after : this.after;
    return after && canWaitFor(job, data.jobs, data.state).some((o) => o.id === after) ? after : null;
  }

  async finishAllocation(cx, job, route, after, pr, action, overlay) {
    if (jobById(job.id)?.hash !== job.hash || allocationFor(job, data.state) ||
      running.allocations.has(job.id) || running.deletions.has(job.id)) return;
    running.allocations.add(job.id);
    changed();
    try {
      await saveAllocation(job, route, action === "auto" || (action === "save" && job.launch === "auto"), pr, after);
    } catch (e) {
      notify({ title: `Couldn't save allocation for ${job.title}`, body: String(e?.message ?? e), level: "error" });
      return;
    } finally {
      running.allocations.delete(job.id);
      changed();
    }
    const launchNow = action === "launch" || (action === "auto" && !dispatching &&
      dueNow().includes(job));
    if (!launchNow || requestLaunch(job, cx, action === "auto")) closeOverlay(overlay);
  }

  /** A launched job's "finished" line: how it finishes, and Mark finished for when you say so. */
  /** Unresolved warnings and errors, with where the log is. */
  problemsSection(t, job) {
    const s = jobState(job.id);
    const problems = problemsOf(s, isFinished(s));
    const stopped = s.launched?.stopped && !isFinished(s) ? s.launched.stopped : null;
    if (!problems.length && !stopped) return [];
    const log = logPath(job.id);
    return [
      div().pt(10).text_size(12.5).font_medium().text_color(LIGHT.yellow).child(stopped ? `Stopped: ${stopped.reason}` : "Warnings"),
      ...problems.map((p) => div().pt(4).text_size(11.5).text_color(LIGHT.yellow)
        .child(selectable(`problem-${p.code}`, `${p.message} · since ${ago(p.since)}${p.count > 1 ? ` · ×${p.count}` : ""}`))),
      h_flex().pt(4).gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child(selectable("problem-log", `Log: ${log}`)))
        .child(chip(t, "open-log", "Open log", false, (_e, cx) => cx.spawn(async () => exec("open", ["-t", log])), "Open the job's log in your text editor."))
        .child(chip(t, "copy-log", "Copy path", false, (_e, cx) => { cx.write_to_clipboard(log); notify({ title: "Log path copied", level: "info" }); })),
    ];
  }

  finishedSection(t, job) {
    const launched = jobState(job.id).launched;
    const marked = Boolean(launched?.markedFinishedAt);
    const finished = isFinished(jobState(job.id));
    const waiting = data.jobs.filter((j) => j.id !== job.id && waitFor(j, data.state) === job.id);
    const text = marked ? `You marked it finished ${ago(launched.markedFinishedAt)}.`
      : finished ? "Finished."
        : launched?.pr && launched.pr.mode !== "off" ? "Finished once its PR is merged." : "Finished once its agent has worked and stopped.";
    return [h_flex().pt(10).gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(finished ? LIGHT.green : t.dim)
        .child(selectable("finished-note", `${text}${waiting.length ? ` Waiting on it: ${waiting.map((j) => j.title).join(", ")}.` : ""}`)))
      .when(marked || !finished, (el) => el.child(chip(t, "mark-finished", marked ? "Unmark finished" : "Mark finished", marked,
        (_e, cx) => cx.spawn(async () => { await markFinished(job, !marked); cx.notify(); }),
        marked ? "Jobs waiting on it wait again (unless they've launched)." : "Jobs waiting on it can launch now. Its PR, if any, is still watched.")))];
  }

  section(t, title) {
    return div().pt(16).pb(6).text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  estimateSection(t, job) {
    const run = running.estimates.get(job.id);
    const est = currentVersion(job, run);
    const { choices, suggested } = estimatorChoices(data.catalog, data.pools, data.judged, job.agents);
    const key = (c) => `${c.agent.id}/${c.model.id}`;
    const picked = choices.find((c) => key(c) === this.estimator && c.usable) ?? suggested;
    const els = [div().pt(6).pb(6).text_size(12).text_color(t.muted)
      .child(selectable("estimate-intro", "The estimate uses allowance to suggest a size, model and effort."))];
    els.push(v_flex().gap(2).children(choices.map((c) => {
      const selected = picked && key(c) === key(picked);
      const j = c.judgement ?? { light: "red", reason: "No allowance reading" };
      return h_flex().id(`est-${key(c)}`).h(30).px(8).gap(8).items_center().rounded(7).border_1()
        .border_color(selected ? t.accent : "#00000000").bg(selected ? t.selected : "#00000000")
        .when(c.usable, (el) => el.cursor_pointer().hover((st) => st.bg(selected ? t.selected : t.hover)))
        .when(!c.usable, (el) => el.opacity(0.5).cursor_not_allowed())
        .tooltip(`${LIGHT_WORD[j.light]}: ${j.reason}`)
        .on_click((_e, cx) => { if (c.usable) { this.estimator = key(c); cx.notify(); } })
        .child(dot(j.light))
        .child(div().flex_none().text_size(12.5).text_color(t.foreground).child(`${c.agent.name} · ${c.model.label}`))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(selectable(`est-reason-${key(c)}`, j.reason)))
        .when(suggested && key(c) === key(suggested), (el) => el.child(div().flex_none().text_size(11).text_color(LIGHT.green).child("Suggested")));
    })));
    const busy = run && !run.failed;
    const lastRun = currentVersion(job, lastRuns.get(job.id));
    els.push(h_flex().pt(8).gap(8).flex_wrap().items_center()
      .child(button(t, "run-estimate", busy ? `Estimating with ${run.label}…` : picked ? `Estimate with ${picked.agent.name} ${picked.model.label}` : "No big model has allowance",
        "secondary", (_e, cx) => {
          this.show = null;
          this.route = null;
          this.size = null;
          ask({ type: "estimate", id: job.id, hash: job.hash, agentId: picked.agent.id, modelId: picked.model.id }, cx);
        }, busy || !picked))
      .when(busy, (el) => el
        .child(div().text_size(12).text_color(t.muted).frames(SPINNER, 90))
        .child(div().text_size(12).text_color(t.muted).child(elapsed(Date.now() - run.startedAt))))
      .child(div().flex_1())
      .child(chip(t, "show-prompt", this.show === "prompt" ? "Hide prompt" : "Show prompt", this.show === "prompt",
        (_e, cx) => this.togglePrompt(job, cx)))
      .when(Boolean(lastRun && !busy), (el) => el.child(chip(t, "show-reply", this.show === "reply" ? "Hide reply" : "Show reply",
        this.show === "reply", (_e, cx) => { this.show = this.show === "reply" ? null : "reply"; cx.notify(); })))
      .when(Boolean(lastRun?.log && !busy), (el) => el.child(chip(t, "open-log", "Open log", false,
        (_e, cx) => cx.spawn(async () => exec("open", [lastRun.log])), lastRun.log))));
    if (est?.failed) els.push(div().pt(8).text_size(12).text_color(LIGHT.red).child(selectable("estimate-error", est.error)));
    if (this.show === "prompt") els.push(this.textBox(t, "prompt-text", lastRun?.prompt || this.preview));
    if (this.show === "reply" && lastRun) {
      const text = [lastRun.reply || "(no reply)", lastRun.stderr?.trim() ? `\n--- ${lastRun.by.label} errors\n${lastRun.stderr.trim()}` : ""].join("");
      els.push(this.textBox(t, "reply-text", text));
    }
    return els;
  }

  /** The job's prompt; until the job launches, an editor for it. Saving rewrites the job file,
   *  which (like any edit of the file) clears a saved allocation. */
  promptSection(t, job, allocation, launched) {
    // A launch that starts while the editor is open runs the prompt as it was: editing it then
    // would make the running job look queued again.
    const started = (j) => running.launches.has(j.id)
      || Boolean(allocationFor(j, data.state) && currentVersion(j, jobState(j.id).launched));
    if (this.promptEdit && !this.promptEdit.saving && started(job)) this.promptEdit = null;
    const edit = this.promptEdit;
    if (!edit) {
      return [
        scrollText(t, "prompt", job.prompt, { maxH: 150, size: 12, color: t.foreground }).mt(10),
        ...(launched || started(job) ? [] : [h_flex().pt(6).gap(6).flex_wrap().child(chip(t, "edit-prompt", "Edit prompt", false, (_e, cx) => {
          const state = TextareaState.new({ value: job.prompt, rows: 7 });
          state.on("change", (_e, cx) => cx.notify());
          this.promptEdit = { state, saving: false, error: null };
          state.focus();
          cx.notify();
        }, allocation ? "Saving an edit clears this job's allocation and Auto." : null))
          .child(chip(t, "edit-job", "Edit job details", false, () => {
            closeOverlay(props().overlay);
            this.openAdd(job.id);
          }, `Rework the title, prompt, repo, agents and the rest in the add form${allocation ? ". Saving a change clears this job's allocation and Auto." : "."}`))]),
      ];
    }
    const text = edit.state.value().trim();
    const save = (cx) => cx.spawn(async (cx) => {
      const text = edit.state.value().trim();
      if (!text || edit.saving) return;
      if (text === job.prompt || started(job)) { this.promptEdit = null; cx.notify(); return; }
      // Held like an allocation change, so no launch (Auto included) starts while the file is rewritten.
      if (running.launches.has(job.id) || running.allocations.has(job.id) || running.deletions.has(job.id)) {
        edit.error = "The job is busy; try again in a moment.";
        cx.notify();
        return;
      }
      running.allocations.add(job.id);
      edit.saving = true;
      edit.error = null;
      cx.notify();
      try {
        const hash = await rewriteJob(job, (raw) => { raw.prompt = text; });
        // Keep the choices made in this dialog: the edit is ours, not a different job.
        this.editHash = hash;
        this.preview = "";
        this.promptEdit = null;
        await record({ type: "edited", job: job.id });
        await reloadJobs();
      } catch (e) {
        edit.saving = false;
        edit.error = String(e?.message ?? e);
      } finally {
        running.allocations.delete(job.id);
        changed();
      }
      cx.notify();
    });
    return [
      Textarea.new(edit.state).mt(10).w_full().h(150).p(10).rounded(8).border_1().border_color(t.input)
        .bg(t.background).text_size(12),
      h_flex().pt(6).gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(edit.error ? LIGHT.yellow : t.dim).child(edit.error ? selectable("prompt-edit-error", edit.error)
          : (allocation ? "Saving clears this job's allocation and Auto; choose them again after." : "")))
        .child(button(t, "cancel-prompt", "Cancel", "secondary", (_e, cx) => { this.promptEdit = null; cx.notify(); }))
        .child(button(t, "save-prompt", edit.saving ? "Saving…" : "Save prompt", "primary", (_e, cx) => save(cx),
          edit.saving || !text)),
    ];
  }

  allocationSection(t, job, route) {
    const s = jobState(job.id);
    const estimate = currentVersion(job, s.estimate);
    const pinned = pinnedRoute(data.catalog, job);
    const options = pinned && !estimate ? [pinned] : routeOptions(data.catalog, job, estimate);
    const els = [this.section(t, "Allocation")];
    els.push(v_flex().gap(4).children(options.map((r) => {
      const selected = route?.agent === r.agent;
      const { judgement: j } = jobRouteStatus(job, selected ? route : r);
      return v_flex().id(`route-${r.agent}`).px(10).py(6).gap(2).rounded(8).border_1()
        .border_color(selected ? t.accent : t.border).bg(selected ? t.selected : "#00000000").cursor_pointer()
        .on_click((_e, cx) => { if (!selected) { this.route = { ...r }; cx.notify(); } })
        .child(h_flex().gap(8).items_center()
          .child(dot(j.light))
          .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(selectable(`route-name-${r.agent}`, routeText(selected ? route : r))))
          .when(estimate?.recommended === r.agent, (el) => el.child(div().text_size(11).text_color(t.muted).child("recommended"))))
        .when(Boolean(r.why), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(selectable(`route-why-${r.agent}`, r.why))))
        .child(div().text_size(11.5).text_color(t.dim).child(selectable(`route-status-${r.agent}`, `${LIGHT_WORD[j.light]}: ${j.reason}`)));
    })));
    const agent = agentOf(data.catalog, route?.agent);
    if (agent) {
      els.push(h_flex().pt(8).gap(4).flex_wrap().items_center()
        .child(div().w(52).text_size(11.5).text_color(t.dim).child("Model"))
        .children(agent.models.map((m) => chip(t, `model-${m.id}`, m.label, modelOf(agent, route.model)?.id === m.id,
          (_e, cx) => { this.route = { ...route, model: m.id, effort: fitEffort(agent, m.id, route.effort) }; cx.notify(); }, m.tier))));
      els.push(h_flex().pt(4).gap(4).flex_wrap().items_center()
        .child(div().w(52).text_size(11.5).text_color(t.dim).child("Effort"))
        .children(effortsOf(agent, route.model).map((e) => chip(t, `effort-${e}`, e, route.effort === e,
          (_e, cx) => { this.route = { ...route, effort: e }; cx.notify(); }))));
    }
    return els;
  }

  renderJob(t) {
    const p = props();
    const job = jobById(p.id);
    if (!job) {
      return v_flex().size_full().p(18).bg(t.popover).gap(8).text_color(t.foreground)
        .child(div().text_size(14).child(data.loaded ? "This job is gone." : "Loading…"))
        .child(h_flex().child(div().flex_1()).child(button(t, "close", "Close", "secondary", () => closeOverlay(p.overlay))));
    }
    if (this.editHash !== job.hash) {
      this.editHash = job.hash;
      this.route = this.size = this.estimator = this.show = null;
      this.after = this.pr = undefined;
      this.preview = "";
      this.showEstimator = false;
      this.promptEdit = null;
    }
    const s = jobState(job.id);
    const allocation = allocationFor(job, data.state);
    const launched = allocation && currentVersion(job, s.launched);
    const route = allocation?.route ?? this.currentRoute(job);
    const status = route ? jobRouteStatus(job, route).judgement : null;
    const after = allocation ? waitFor(job, data.state) : this.draftAfter(job);
    const wait = blockedBy(job, data.jobs, data.state, after);
    const pr = allocation?.pr ?? this.pr ?? job.pr;

    const body = [
      h_flex().items_center().gap(8)
        .child(copyJobTitle(job, `copy-title-dialog-${job.id}`).flex_1().text_size(15).font_semibold())
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")),
      div().pt(4).text_size(11.5).text_color(t.dim)
        .child(selectable("job-meta", `${job.repo} · ${job.agents.join(", ")} · priority ${job.priority} · ${job.id}.json`)),
      div().pt(2).text_size(11.5).text_color(t.dim).child(selectable("job-base", `Starts from ${BASE_TEXT(job.base)}, taken when it launches.`)),
      div().pt(2).text_size(11.5).text_color(t.dim)
        .child(selectable("job-permissions", `Permissions · ${PERMISSION_PROFILES[launched ? launched.permissions ?? "default" : job.permissions].label}`)),
      ...this.promptSection(t, job, allocation, launched),
    ];

    // Also for a job that never launched: a failed launch leaves its error and log here.
    body.push(...this.problemsSection(t, job));
    if (allocation) {
      body.push(this.section(t, launched ? "Launched" : "Allocation"));
      body.push(h_flex().gap(8).items_center()
        .child(dot(status.light))
        .child(div().text_size(12.5).font_medium().child(selectable("route-text", routeText(route))))
        .child(div().text_size(11.5).text_color(t.dim).child(selectable("route-size", SIZE_LABEL[route.size] ?? "Medium"))));
      body.push(div().pt(4).text_size(12).text_color(t.muted).child(selectable("route-judgement", `${LIGHT_WORD[status.light]}: ${status.reason}`)));
      if (!launched && allocation.auto) {
        const auto = queueDisplay()(job, wait).status;
        body.push(div().pt(8).text_size(12).text_color(t.accent)
          .child(selectable("auto-note", auto.text === auto.tip ? auto.text : `${auto.text}\n${auto.tip}`)));
      }
      if (launched) {
        body.push(div().pt(4).text_size(12).text_color(t.muted)
          .child(selectable("launched-where", `${ago(s.launched.at)} on ${s.launched.branch}, from ${baseText(s.launched.base)}, in ${s.launched.folder}`)));
        if (s.launched.base?.note) body.push(div().pt(4).text_size(12).text_color(LIGHT.yellow).child(selectable("base-note", s.launched.base.note)));
        if (canBrake(s) || (!isFinished(s) && launched.takenOver)) {
          body.push(h_flex().pt(10).gap(8).items_center()
            .child(div().flex_1().min_w(0).text_size(12).text_color(launched.braked ? LIGHT.yellow : t.dim)
              .child(selectable("brake-status", brakeStatus(launched) || "Allowance brake is on.")))
            .when(!launched.noBrake && !launched.takenOver, (el) => el.child(chip(t, "let-finish", "Let it finish", false,
              (_e, cx) => cx.spawn(async () => { await letFinish(job, launched); cx.notify(); }),
              "Let this run spend its pool's reserve."))));
          if (launched.braked) body.push(div().pt(4).text_size(11.5).text_color(t.dim)
            .child(selectable("brake-error", launched.braked.error ?? launched.braked.reason)));
        }
        const w = s.launched.pr;
        if (w) {
          body.push(h_flex().pt(10).gap(8).items_center()
            .child(div().flex_1().min_w(0).text_size(12.5).font_medium().child(selectable("pr-status", `${PR_MODE_TEXT[w.mode]}: ${prStatus(w)}`)))
            .when(Boolean(w.url), (el) => el.child(chip(t, "open-pr", "Open PR", false, (_e, cx) => cx.spawn(async () => exec("open", [w.url])), w.url)))
            .when(!PR_DONE.has(w.phase), (el) => el.child(chip(t, "stop-watch", "Stop watching", false,
              (_e, cx) => cx.spawn(async () => { await patchWatch(job.id, { phase: "ended" }); cx.notify(); })))));
          body.push(div().pt(4).text_size(11.5).text_color(t.dim).child(selectable("pr-note", w.number
            ? `Checked every ${shortDuration(timing().prPollMs)}. Only trusted reviewers' feedback goes to the agent, up to ${MAX_ROUNDS} rounds.${w.mode === "merge" ? " Approval from a trusted reviewer or your own 👍 merges it." : ""}`
            : "Waiting for the agent to open the PR.")));
          if (w.error) body.push(div().pt(4).text_size(11.5).text_color(LIGHT.yellow).child(selectable("pr-error", w.error)));
        }
        body.push(...this.finishedSection(t, job));
      }
    } else {
      body.push(this.section(t, "Size"));
      body.push(h_flex().gap(6).flex_wrap().items_center()
        .children(SIZES.map((size) => chip(t, `size-${size}`, SIZE_LABEL[size], route?.size === size,
          (_e, cx) => { this.size = size; cx.notify(); }, SIZE_TEXT[size])))
        .child(chip(t, "toggle-estimate", this.showEstimator ? "Hide estimate" : "Estimate with a model", this.showEstimator,
          (_e, cx) => { this.showEstimator = !this.showEstimator; cx.notify(); })));
      if (this.showEstimator) body.push(...this.estimateSection(t, job));
      if (route) body.push(...this.allocationSection(t, job, route));
      else body.push(div().pt(8).text_size(12).text_color(t.dim).child(selectable("no-route", "Choose a job agent with a model and effort in the catalog.")));
    }
    if (!launched) {
      body.push(this.section(t, "Wait for"));
      body.push(waitChips(t, after, canWaitFor(job, data.jobs, data.state), (id, cx) => {
        if (allocation) cx.spawn(async () => setAfter(job, id));
        else { this.after = id; cx.notify(); }
      }));
      body.push(div().pt(6).text_size(11.5).text_color(wait ? t.accent : t.dim).child(selectable("wait-note", wait
        ? `Waits for ${wait.job.title}, which ${wait.why}. Then it starts from the remote's latest, so its work goes on top.`
        : after ? "What it waited for is finished: it can launch." : "Launches on its own terms. Pick a job to launch this one after it's finished (PR merged, or the agent done).")));
      if (wait && jobState(wait.job.id).launched) {
        body.push(h_flex().pt(6).child(chip(t, "mark-after-finished", `Mark ${wait.job.title} finished`, false,
          (_e, cx) => cx.spawn(async () => { await markFinished(wait.job, true); cx.notify(); }),
          "If it's done as far as you're concerned (you merged it, or it's good enough), this one can launch.")));
      }
      body.push(this.section(t, "When it's done"));
      body.push(h_flex().gap(6).flex_wrap().items_center().children(["off", "review", "merge"].map((m) => chip(t, `pr-${m}`, PR_MODE_TEXT[m],
        pr === m, (_e, cx) => {
          if (allocation) cx.spawn(async () => setPrMode(job, m));
          else { this.pr = m; cx.notify(); }
        }))));
      body.push(div().pt(6).text_size(11.5).text_color(t.dim).child(selectable("pr-mode-note", pr === "off"
        ? "The agent just does the work."
        : `The agent opens a PR. Only trusted reviewers' feedback goes back to the agent (up to ${MAX_ROUNDS} rounds, each ending in "@codex review"). ${pr === "merge" ? "Approval from a trusted reviewer or your own 👍 merges it." : "You merge it."}`)));
    }

    const launching = running.launches.has(job.id);
    const busy = launching || running.brakes.has(job.id) || running.allocations.has(job.id) || running.deletions.has(job.id);
    const finished = launched && isFinished(s);
    const footer = h_flex().pt(18).gap(8).flex_wrap().items_center()
      .child(button(t, "delete", "Delete job", "danger", (_e, cx) => cx.spawn(async () => {
        const current = jobState(job.id);
        if (jobById(job.id)?.hash !== job.hash ||
          (finished && (current.launched?.hash !== job.hash || !isFinished(current)))) return;
        await removeJob(job.id);
        closeOverlay(p.overlay);
      }), busy))
      .child(div().flex_1());
    if (allocation) {
      footer.child(button(t, "clear-allocation", launched ? "Queue again" : "Clear allocation", "secondary",
        (_e, cx) => cx.spawn(async () => {
          this.route = null;
          this.size = null;
          this.after = undefined;
          this.pr = undefined;
          await clearAllocation(job);
          cx.notify();
        }), busy));
    }
    if (launched) {
      const space = agentSpace(job);
      footer.child(button(t, "go-to-agent", space ? "Go to agent" : "Agent closed", "primary",
        () => { if (space) { run("space.select", { id: space.id }); closeOverlay(p.overlay); } }, !space));
    } else {
      const finish = (action, cx) => cx.spawn(async (cx) => this.finishAllocation(cx, job, route, after, pr, action, p.overlay));
      if (!allocation) {
        footer.child(button(t, "save-allocation", "Save allocation", "secondary", (_e, cx) => finish("save", cx), busy || !route));
      }
      // Launch now starts the job straight away, even while another job holds its agent's Auto
      // slot, so it's the secondary choice; Auto (which waits its turn) is primary, at the right.
      footer.child(button(t, "launch", launching ? "Launching…" : wait ? "Waiting" : status?.light === "red" ? "Not yet" : "Launch now", "secondary",
        (_e, cx) => {
          if (!allocation) finish("launch", cx);
          else if (requestLaunch(job, cx)) closeOverlay(p.overlay);
        }, busy || !route || Boolean(wait) || status?.light === "red"));
      footer.child(allocation?.auto
        ? button(t, "auto", "Cancel Auto", "secondary", (_e, cx) => cx.spawn(async () => { await setAuto(job, false); cx.notify(); }), busy)
        : button(t, "auto", "Auto", "primary", (_e, cx) => {
          if (!allocation) finish("auto", cx);
          else if (autoLaunch(job, cx)) closeOverlay(p.overlay);
        }, busy || !route));
    }
    // The title and its details stay at the top, the buttons at the bottom; the rest scrolls.
    const head = body.splice(0, 2);
    return v_flex().id("job-dialog").size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground).text_size(13)
      .children(head)
      .child(v_flex().id("job-body").flex_1().min_h(0).pr(12).overflow_y_scrollbar()
        .child(v_flex().flex_none().w_full().children(body)))
      .child(footer);
  }

  // ---------- Add dialog ----------

  initAdd(cx) {
    loadIfNeeded(cx);
    this.adding = true;
    // Editing a queued job: the form starts from its file, and the add form's draft is left alone.
    this.editing = props()?.edit ?? null;
    this.editingHash = null;
    this.draftSeq = 0;
    this.titleSeq = 0;
    this.titleStatus = null;
    this.prompt = TextareaState.new({ value: "", placeholder: "What the agent should do. It gets this as its first message.", rows: 7 });
    this.title = InputState.new({ value: "", placeholder: "Suggested from the prompt, or type your own" });
    this.prompt.on("change", (_e, cx) => {
      this.keepDraft(cx);
      if (!this.titleManual) this.scheduleTitle(cx);
      cx.notify();
    });
    this.title.on("change", (_e, cx) => {
      // Typing a title overrides the suggestion; clearing it hands the title back to the model.
      if (!this.settingTitle) {
        this.titleManual = Boolean(this.title.value().trim());
        this.titleSeq++;
        this.titleStatus = null;
        if (!this.titleManual) this.scheduleTitle(cx);
      }
      this.keepDraft(cx);
      cx.notify();
    });
    const f = focused();
    this.focusedRepo = (f?.pane && panes().find((pn) => pn.pane === f.pane)?.cwd) || "";
    this.repos = null;
    if (this.editing) this.applyJob(jobById(this.editing));
    else this.applyDraft(draft);
    cx.spawn(async (cx) => {
      this.repos = await repoChoices(this.focusedRepo);
      // The focused pane's folder becomes its repo's main checkout, or nothing outside a repo.
      if (!this.editing && this.repo === this.focusedRepo) this.repo = this.repos.find((r) => r.folders.includes(this.repo))?.path ?? "";
      cx.notify();
    });
    this.installed = null;
    this.error = "";
    if (checking()) return;
    // Opened before the sidebar read the draft: read it now, unless typing has begun.
    if (this.editing && !this.editingHash) {
      // Opened before the jobs were read: fill the form once they are.
      cx.spawn(async (cx) => {
        if (!data.loaded) await reloadJobs();
        if (!this.editingHash && !this.title.value() && !this.prompt.value()) this.applyJob(jobById(this.editing));
        cx.notify();
      });
    } else if (!this.editing && draft === undefined) {
      cx.spawn(async (cx) => {
        const saved = await loadDraft();
        if (draft === undefined) draft = saved;
        if (!this.title.value() && !this.prompt.value()) this.applyDraft(draft);
        cx.notify();
      });
    }
    this.prompt.focus();
    cx.timer.after(200, () => this.prompt.focus());
    cx.spawn(async (cx) => {
      try {
        this.installed = await installedAgents();
        // A job being edited keeps the agents its file names, installed or not.
        if (!this.editing) {
          if (!this.draftHadAgents) {
            this.agents = new Set(this.availableAgents());
          } else {
            for (const id of [...this.agents]) if (!this.installed.has(id)) this.agents.delete(id);
            if (!this.agents.size && this.installed.size) this.agents.add([...this.installed][0]);
          }
        }
      } catch {}
      cx.notify();
    });
  }

  /** The agents available to run a job: installed agents if known, else all catalog agents. */
  availableAgents() {
    const installed = this.installed;
    if (!installed || !installed.size) return data.catalog.agents.map((a) => a.id);
    return data.catalog.agents.filter((a) => installed.has(a.id)).map((a) => a.id);
  }

  // The other fields first: setting a text field may fire its change handler, which reads them.
  applyDraft(d) {
    this.repo = d?.repo || this.focusedRepo;
    this.draftHadAgents = Boolean(d?.agents);
    this.agents = new Set(d?.agents ?? this.availableAgents());
    this.priority = d?.priority ?? 2;
    this.prMode = d?.pr ?? "off";
    this.permissions = d?.permissions ?? "default";
    this.afterId = d?.after ?? null;
    // An older draft has no flag: a title in it was typed by hand.
    this.titleManual = Boolean(d?.title?.trim()) && (d?.titleManual ?? true);
    this.titleSeq++;
    this.titleStatus = null;
    this.setTitle(d?.title ?? "");
    this.prompt.set_value(d?.prompt ?? "");
  }

  /** Fills the form from a queued job; its title counts as typed, so no suggestion replaces it. */
  applyJob(job) {
    if (!job) return;
    this.editingHash = job.hash;
    this.applyDraft({ ...jobFields(job, data.state), titleManual: true });
  }

  /** Sets the title field without counting it as typed by hand. */
  setTitle(text) {
    this.settingTitle = true;
    try { this.title.set_value(text); } finally { this.settingTitle = false; }
  }

  /** Suggests a title once typing in the prompt stops, unless one was typed by hand. */
  scheduleTitle(cx, delay = TITLE_AFTER_MS) {
    const seq = ++this.titleSeq;
    cx.timer.after(delay, (cx) => {
      if (seq === this.titleSeq && !this.titleManual) this.suggest(cx, seq);
    });
  }

  /** One model request at a time: asked again while one runs, it runs once more afterwards, on
   *  the prompt as it is then, so a pause in typing doesn't start another process. */
  suggest(cx, seq = ++this.titleSeq) {
    if (this.titleBusy) {
      this.titleAgain = true;
      return;
    }
    const prompt = this.prompt.value().trim();
    if (prompt.length < TITLE_MIN_PROMPT) {
      this.titleStatus = null;
      return cx.notify();
    }
    const choices = titleChoices(data.catalog, {
      installed: this.installed, pools: data.pools, judged: data.judged, jobAgents: [...this.agents],
    });
    this.titleStatus = { busy: true, by: choices[0] ? `${choices[0].agent.name} ${choices[0].model.label}` : "" };
    cx.notify();
    this.titleBusy = true;
    this.titleAgain = false;
    cx.spawn(async (cx) => {
      let status = null;
      try {
        const { title, by } = await suggestTitle({ prompt, choices, exec, cwd: this.repo ? expandHome(this.repo) : undefined });
        status = { by, title };
      } catch (e) {
        status = { error: String(e?.message ?? e) };
      }
      this.titleBusy = false;
      if (this.titleAgain && !this.titleManual) return this.suggest(cx);
      if (seq !== this.titleSeq || this.titleManual) return;
      if (status.title) this.setTitle(status.title);
      this.titleStatus = status.title ? { by: status.by } : status;
      this.keepDraft(cx);
      cx.notify();
    });
  }

  /** Back to a suggested title, now. */
  resuggest(cx) {
    this.titleManual = false;
    this.suggest(cx);
  }

  /** Remembers the form now and writes it to disk shortly after typing stops. */
  keepDraft(cx) {
    if (!this.agents || this.editing) return;
    const d = {
      title: this.title.value(), titleManual: this.titleManual, prompt: this.prompt.value(), repo: this.repo,
      agents: [...this.agents], priority: this.priority, pr: this.prMode, permissions: this.permissions, after: this.afterId, at: Date.now(),
    };
    draft = d.title.trim() || d.prompt.trim() ? d : null;
    const seq = ++this.draftSeq;
    cx.timer.after(500, (cx) => {
      if (seq === this.draftSeq) cx.spawn(async () => saveDraft(draft));
    });
  }

  clearDraft(cx) {
    this.applyDraft(null);
    this.keepDraft(cx);
    this.prompt.focus();
    cx.notify();
  }

  renderAdd(t) {
    const p = props();
    const title = this.title.value().trim();
    const prompt = this.prompt.value().trim();
    const editing = this.editing ? jobById(this.editing) : null;
    if (this.editing && !editing && data.loaded) {
      return v_flex().size_full().p(18).bg(t.popover).gap(8).text_color(t.foreground)
        .child(div().text_size(14).child("This job is gone."))
        .child(h_flex().child(div().flex_1()).child(button(t, "close", "Close", "secondary", () => closeOverlay(p.overlay))));
    }
    // Once it has launched (or is launching), the job is what ran: it can't be reworked.
    const launchedNow = editing && (running.launches.has(editing.id)
      || Boolean(allocationFor(editing, data.state) && currentVersion(editing, jobState(editing.id).launched)));
    const can = Boolean(title && prompt && this.repo && this.agents.size) && !launchedNow && !this.saving
      && (!this.editing || Boolean(editing));
    // Any job not finished yet; a new job has nothing waiting on it, so there's no loop. An
    // edited job can't wait for itself or for a job that waits on it.
    const waitOptions = editing ? canWaitFor(editing, data.jobs, data.state) : data.jobs.filter((j) => !isFinished(jobState(j.id)));
    // An edited job keeps what it waits for even when that isn't offered (a finished or missing job).
    const original = editing ? jobFields(editing, data.state).after : null;
    if (original && !waitOptions.some((j) => j.id === original)) {
      waitOptions.push(jobById(original) ?? { id: original, title: `${original} (not in the queue)` });
    }
    const afterId = waitOptions.some((j) => j.id === this.afterId) ? this.afterId : null;
    const available = this.availableAgents();
    const allSelected = available.length > 0 && available.every((id) => this.agents.has(id));
    const label = (text) => div().pt(14).pb(6).text_size(11.5).text_color(t.dim).child(text);
    const status = this.titleStatus;
    const statusText = this.titleManual ? "· typed by you"
      : status?.busy ? `· suggesting${status.by ? ` with ${status.by}` : ""}…`
      : status?.error ? `· couldn't suggest one, so type it: ${status.error}`
      : status?.by && title ? `· suggested by ${status.by}, edit to override`
      : prompt.length < TITLE_MIN_PROMPT && !title ? "· suggested once you've written the prompt" : "";
    const backToJob = () => {
      closeOverlay(p.overlay);
      this.openJob(this.editing);
    };
    const fields = () => ({
      title, prompt, repo: this.repo, agents: [...this.agents], priority: this.priority,
      pr: this.prMode, permissions: this.permissions, after: afterId,
    });
    const saveEdit = async (cx) => {
      // Held like an allocation change, so no launch (Auto included) starts while the file is rewritten.
      const id = editing.id;
      if (running.launches.has(id) || running.allocations.has(id) || running.deletions.has(id)) {
        this.error = "The job is busy; try again in a moment.";
        return cx.notify();
      }
      running.allocations.add(id);
      this.saving = true;
      this.error = "";
      cx.notify();
      try {
        // Checked against the file as the form read it, so an edit made elsewhere meanwhile isn't overwritten.
        // An unchanged form writes the same text back: the hash stays, and so do the allocation and Auto.
        const hash = await rewriteJob({ ...editing, hash: this.editingHash }, (raw) => applyJobFields(raw, fields()));
        if (hash !== this.editingHash) {
          await record({ type: "edited", job: id });
          await reloadJobs();
        }
        backToJob();
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        running.allocations.delete(id);
        this.saving = false;
        changed();
      }
      cx.notify();
    };
    const save = (cx) => cx.spawn(async (cx) => {
      if (!can) return;
      if (editing) return saveEdit(cx);
      try {
        const id = jobId(title);
        await writeNewJob(id, jobText(fields()));
        await record({ type: "added", job: id });
        draft = null;
        this.draftSeq++;
        await saveDraft(null);
        await reloadJobs();
        // Second step: the job's dialog opens on its launch options.
        closeOverlay(p.overlay);
        this.openJob(id);
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
    return v_flex().id("add-dialog").size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter") { save(cx); cx.stop_propagation(); }
      })
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(editing ? `Edit job · ${editing.id}` : title || prompt ? "Add a job · draft" : "Add a job"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(v_flex().id("add-body").flex_1().min_h(0).pr(12).overflow_y_scrollbar().child(v_flex().flex_none().w_full()
      .child(label("Prompt"))
      .child(Textarea.new(this.prompt).w_full().h(150).p(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.8))
      .child(h_flex().items_end().gap(8)
        .child(label("Title"))
        .child(div().flex_1().min_w(0).pb(6).truncate().text_size(11).text_color(status?.error ? LIGHT.red : t.dim).child(statusText))
        .when(Boolean(this.titleManual || status?.error) && prompt.length >= TITLE_MIN_PROMPT, (el) => el.child(div().pb(4)
          .child(chip(t, "suggest-title", "Suggest", false, (_e, cx) => this.resuggest(cx),
            "Replace this title with one suggested from the prompt.")))))
      .child(Input.new(this.title).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.8))
      .child(label("Repository (runs in a new worktree)"))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .children((this.repos ?? []).map((r, i) => chip(t, `repo-${i}`, r.name,
          r.folders.includes(expandHome(this.repo)), (_e, cx) => { this.repo = r.path; this.keepDraft(cx); cx.notify(); }, r.path)))
        .when(this.repos === null, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Finding open repos…")))
        .child(button(t, "pick-repo", "Choose…", "secondary", (_e, cx) => cx.spawn(async (cx) => {
          const folder = await pickFolder({ prompt: "Use this repository" });
          if (folder) { this.repo = folder; this.keepDraft(cx); cx.notify(); }
        }))))
      .child(div().pt(6).truncate().text_size(11.5).text_color(this.repo ? t.muted : t.dim)
        .child(this.repo || "Choose a repo open in Herdr, or a folder"))
      .child(label("Agents that may do it"))
      .child(h_flex().gap(6).flex_wrap()
        .when(available.length > 1, (el) => el.child(chip(t, "agent-all", "All available", allSelected, (_e, cx) => {
          if (allSelected) {
            for (const id of available) this.agents.delete(id);
          } else {
            for (const id of available) this.agents.add(id);
          }
          this.keepDraft(cx);
          cx.notify();
        }, allSelected ? "Deselect all available agents" : "Select all available agents")))
        .children(data.catalog.agents.map((a) => {
          const missing = this.installed && !this.installed.has(a.id);
          return chip(t, `agent-${a.id}`, missing ? `${a.name} (not installed)` : a.name, this.agents.has(a.id), (_e, cx) => {
            // A job being edited may name one that isn't installed: it can be taken off, not put back.
            if (missing && !this.agents.has(a.id)) return;
            if (this.agents.has(a.id)) this.agents.delete(a.id); else this.agents.add(a.id);
            this.keepDraft(cx);
            cx.notify();
          });
        })))
      .child(label("Priority"))
      .child(h_flex().gap(6).flex_wrap().children([1, 2, 3].map((n) => chip(t, `prio-${n}`, ["", "1 · high", "2 · normal", "3 · low"][n],
        this.priority === n, (_e, cx) => { this.priority = n; this.keepDraft(cx); cx.notify(); }))))
      .child(label("Permissions"))
      .child(h_flex().gap(6).flex_wrap().children(Object.entries(PERMISSION_PROFILES).map(([profile, info]) => chip(t,
        `permissions-${profile}`, info.label, this.permissions === profile,
        (_e, cx) => { this.permissions = profile; this.keepDraft(cx); cx.notify(); }, info.description))))
      .child(label("When it's done"))
      .child(h_flex().gap(6).flex_wrap().children(["off", "review", "merge"].map((m) => chip(t, `addpr-${m}`, PR_MODE_TEXT[m],
        this.prMode === m, (_e, cx) => { this.prMode = m; this.keepDraft(cx); cx.notify(); },
        m === "off" ? null : `Open a PR and address trusted reviewers' feedback (up to ${MAX_ROUNDS} rounds).${m === "merge" ? " Approval from a trusted reviewer or your own 👍 merges it." : ""}`))))
      .when(waitOptions.length > 0, (el) => el
        .child(label("Wait for (launches only once that job is finished; newest first, oldest last)"))
        .child(waitChips(t, afterId, waitOptions, (id, cx) => { this.afterId = id; this.keepDraft(cx); cx.notify(); })))
      .when(Boolean(launchedNow), (el) => el.child(div().pt(10).text_size(12).text_color(LIGHT.yellow)
        .child("This job has launched, so it can't be edited now. Use Queue again in its dialog to rework it.")))
      .when(Boolean(this.error), (el) => el.child(div().pt(10).text_size(12).text_color(LIGHT.red).child(selectable("add-error", this.error))))
      .child(div().pt(10).text_size(11).text_color(t.dim).child(editing
        ? `Saves over ${editing.id}.json; it keeps its id. ⌘↵ saves.${allocationFor(editing, data.state) ? " Saving a change clears its allocation and Auto: choose them again after; saving with nothing changed keeps them." : ""}`
        : `Saved as a file in ${paths().jobs}. ⌘↵ adds it. Esc or Close keeps this as a draft.`))
      ))
      .child(h_flex().pt(16).gap(8).flex_wrap()
        .when(!editing && Boolean(title || prompt), (el) => el.child(button(t, "clear", "Clear", "secondary", (_e, cx) => this.clearDraft(cx))))
        .child(div().flex_1())
        .child(editing
          ? button(t, "cancel", "Back to job", "secondary", backToJob)
          : button(t, "cancel", "Close", "secondary", () => closeOverlay(p.overlay)))
        .child(button(t, "save", editing ? (this.saving ? "Saving…" : "Save changes") : "Add to queue", "primary", (_e, cx) => save(cx), !can)));
  }

  render() {
    const t = theme();
    shared(REVISION);
    const p = props() ?? {};
    if (p.dialog === "add") return this.renderAdd(t);
    if (p.dialog === "job") return this.renderJob(t);
    if (p.dialog === "map") return this.renderMap(t);
    if (p.dialog === "settings") return this.renderSettings(t);
    return this.renderSidebar(t);
  }
}
