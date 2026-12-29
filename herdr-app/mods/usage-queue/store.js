// Storage: every read and write of jobs, state and history goes through here, so moving to a
// database later changes only this file.
//
//   <app home>/usage-queue/jobs/<id>.json      job definitions (you, the form, or an agent)
//   <app home>/usage-queue/state.json          each job's estimate, approval and launch (this mod only)
//   <app home>/usage-queue/history/<day>.jsonl what happened, append-only (this mod only)
//   <app home>/usage-queue/logs/<id>.log       a job's problems in detail (see problems.js); removed 7 days after it finishes
//   <app home>/usage-queue/catalog.json        optional: agent and model overrides
//   <app home>/usage-queue/models.json         the models each agent last said it offers (this mod only)
//
// Outside mods/, because Herdr reloads a mod whenever a file in its folder changes.

import * as fs from "fs/promises";
import { createHash } from "crypto";
import { appHome, exec, home, readTextFile, setShared, shared, writeTextFile } from "herdr";
import { mergeCatalog } from "./catalog.js";
import { expiredLogs } from "./cleanup.js";
import { newestCache, noteAnswers, parseModels, staleLists, withModels } from "./models.js";
import { clear, envSecrets, logEntry, problemEvent, raise, redact } from "./problems.js";
import { allocationFor, finishedAt, isFinished, readJob } from "./queue.js";
import { checkIn, CONSUMERS_KEY, contractUsable, poolsFromContract, poolsFromReport, WINDOWS_KEY } from "./rule.js";
import { day } from "./time.js";

export const STATE_VERSION = 1;

export const paths = () => {
  const base = `${appHome()}/usage-queue`;
  return {
    base, jobs: `${base}/jobs`, history: `${base}/history`, logs: `${base}/logs`, state: `${base}/state.json`,
    catalog: `${base}/catalog.json`, models: `${base}/models.json`, draft: `${base}/draft.json`,
  };
};

export async function ensureFolders() {
  const p = paths();
  await fs.mkdir(p.jobs, { recursive: true });
  await fs.mkdir(p.history, { recursive: true });
}

export const hashText = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Every job file: { jobs, problems } where problems are files that couldn't be read. */
export async function loadJobs(state) {
  const dir = paths().jobs;
  let names = [];
  try { names = (await fs.readdir(dir)).filter((n) => n.endsWith(".json")).sort(); } catch { return { jobs: [], problems: [] }; }
  const jobs = [], problems = [];
  for (const name of names) {
    const id = name.slice(0, -5);
    const text = await readTextFile(`${dir}/${name}`);
    if (text === null) continue;
    const { job, error } = readJob(id, text);
    if (error) { problems.push({ id, error }); continue; }
    job.hash = hashText(text);
    job.file = `${dir}/${name}`;
    job.createdAt = state.jobs?.[id]?.createdAt ?? Date.now();
    jobs.push(job);
  }
  return { jobs, problems };
}

function parseState(text) {
  try {
    const s = JSON.parse(text);
    if (s && typeof s === "object" && s.jobs && typeof s.jobs === "object") return s;
  } catch {}
  return null;
}

export async function loadState() {
  const text = await readTextFile(paths().state);
  return (text !== null && parseState(text)) || { version: STATE_VERSION, jobs: {} };
}

/** Changes state.json: reads the file as it is now, applies `change`, writes it atomically. */
export async function updateState(change) {
  const path = paths().state;
  for (let attempt = 0; attempt < 3; attempt++) {
    const text = await readTextFile(path);
    const state = (text !== null && parseState(text)) || { version: STATE_VERSION, jobs: {} };
    change(state);
    state.version = STATE_VERSION;
    try {
      await writeTextFile(path, JSON.stringify(state, null, 2) + "\n", text);
      return state;
    } catch (e) {
      if (attempt === 2) throw e;
    }
  }
}

/** Appends one event to today's history file. */
export async function record(event) {
  const at = Date.now();
  const path = `${paths().history}/${day(at)}.jsonl`;
  const line = JSON.stringify({ version: STATE_VERSION, at, ...event }) + "\n";
  for (let attempt = 0; attempt < 3; attempt++) {
    const text = await readTextFile(path);
    try {
      await writeTextFile(path, (text ?? "") + line, text);
      return;
    } catch (e) {
      if (attempt === 2) console.warn(`usage-queue: couldn't record ${event.type}: ${e}`);
    }
  }
}

export async function writeNewJob(id, text) {
  await ensureFolders();
  await writeTextFile(`${paths().jobs}/${id}.json`, text, null);
}

/** Changes a job file's fields in place, keeping the rest. Refuses if the file changed since
 *  `job` was read (job.hash), so an edit made elsewhere isn't overwritten. Resolves with the new hash. */
export async function rewriteJob(job, change) {
  const text = await readTextFile(job.file);
  if (text === null) throw new Error("The job file is gone.");
  if (hashText(text) !== job.hash) throw new Error("The job file changed since it was opened. Close the job and open it again.");
  const raw = JSON.parse(text);
  change(raw);
  const next = JSON.stringify(raw, null, 2) + "\n";
  await writeTextFile(job.file, next, text);
  return hashText(next);
}

/** How many deleted job ids to remember, so jobs waiting on them know they're gone, not mistyped. */
const DELETED_KEPT = 500;

export async function deleteJob(id) {
  await fs.unlink(`${paths().jobs}/${id}.json`);
  await updateState((s) => {
    delete s.jobs[id];
    s.deleted = Object.fromEntries(Object.entries({ ...(s.deleted ?? {}), [id]: Date.now() })
      .sort((a, b) => b[1] - a[1]).slice(0, DELETED_KEPT));
  });
}

/** Archive or restore the selected completed runs in one write. The saved run and archive
 * timestamp must still match what the user saw, including when undoing an archive. */
export async function setJobArchive(jobs, archive) {
  const now = Date.now();
  let changed;
  const state = await updateState((s) => {
    changed = [];
    for (const job of jobs) {
      const entry = s.jobs[job.id];
      const run = entry?.launched;
      if (!run || run.hash !== job.hash || run.at !== job.at || run.archivedAt !== job.archivedAt ||
          Boolean(run.archivedAt) === archive || !allocationFor(job, s) || !isFinished(entry)) continue;
      if (archive) run.archivedAt = now;
      else delete run.archivedAt;
      changed.push({ ...job, archivedAt: run.archivedAt });
    }
  });
  return { state, changed };
}

/** Saves one estimate run's prompt and output; resolves with the file's path. */
export async function writeEstimateLog(jobId, text) {
  const dir = `${paths().base}/estimates`;
  await fs.mkdir(dir, { recursive: true });
  const path = `${dir}/${jobId}-${stampFile()}.txt`;
  await fs.writeFile(path, text);
  return path;
}

function stampFile(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${day(ms)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

// --- The add form's draft: kept so Esc or a restart doesn't lose what you typed ---

export async function loadDraft() {
  const text = await readTextFile(paths().draft);
  try { return text === null ? null : JSON.parse(text); } catch { return null; }
}

/** Saves the draft, or removes it when it's null. */
export async function saveDraft(draft) {
  const path = paths().draft;
  if (draft === null) {
    if (await fs.exists(path)) await fs.unlink(path);
    return;
  }
  await ensureFolders();
  const text = await readTextFile(path);
  await writeTextFile(path, JSON.stringify(draft, null, 2) + "\n", text);
}

export async function loadCatalog() {
  return withModels(mergeCatalog(await readJson(paths().catalog)), await readJson(paths().models));
}

/** A JSON file's content, or null when it's missing or broken. */
async function readJson(path) {
  try { return JSON.parse(await readTextFile(path)); } catch { return null; }
}

/** The newest model catalog Claude Code cached (one per account), or null. */
async function claudeModelCache() {
  const dir = `${home()}/.claude/cache/model-catalog`;
  const names = (await fs.readdir(dir)).filter((n) => n.endsWith("-cc.json"));
  return newestCache(await Promise.all(names.map((n) => readTextFile(`${dir}/${n}`))));
}

/** Asks each agent which models it offers and saves the answers. `installed`: agent ids to ask, or
 *  null for all. Resolves with { stale, unsized }, what to tell the user (see models.js). */
export async function refreshModels(installed = null) {
  const catalog = mergeCatalog(await readJson(paths().catalog));
  const asked = catalog.agents.filter((a) => a.list && (!installed || installed.has(a.id)));
  const answers = await Promise.all(asked.map(async ({ id, list }) => {
    try {
      if (!list.command) {
        const cache = await claudeModelCache();
        return { id, models: parseModels(list.format, cache?.text), at: cache?.at };
      }
      const r = await exec(list.command[0], list.command.slice(1), { timeout: 60_000 });
      return { id, models: r.code === 0 ? parseModels(list.format, r.stdout) : null };
    } catch {
      return { id, models: null };
    }
  }));
  await ensureFolders();
  const path = paths().models;
  const before = await readTextFile(path);
  const now = Date.now();
  const { saved, unsized } = noteAnswers(catalog, await readJson(path), answers, now);
  await writeTextFile(path, JSON.stringify(saved, null, 2) + "\n", before);
  return { stale: staleLists(asked, saved, now), unsized };
}

/** "~/x" → "/Users/me/x". */
export const expandHome = (path) => (path === "~" || path?.startsWith("~/") ? home() + path.slice(1) : path);

// --- Readings: Usage Monitor's published readings, else its bridge ---

const CONSUMER_ID = "usage-queue";

/**
 * The pools to judge: Usage Monitor's published readings, else its bridge's. Throws when there
 * are none to be had.
 *
 * `fresh`: a job is scheduled, being watched, or waiting to resume. The queue checks in with
 * Usage Monitor as a consumer, so Usage Monitor keeps reading while its readout is hidden. Without
 * published readings (an older Usage Monitor, or none of its views open), it asks the bridge,
 * which refreshes only what's due.
 */
export async function readPools(fresh = false) {
  try {
    const consumers = shared(CONSUMERS_KEY);
    if (fresh || consumers?.[CONSUMER_ID]) setShared(CONSUMERS_KEY, checkIn(consumers, CONSUMER_ID, fresh));
  } catch {}
  let contract = null;
  try { contract = shared(WINDOWS_KEY); } catch {}
  if (contractUsable(contract)) return poolsFromContract(contract);
  return poolsFromReport(await readReport(fresh));
}

let bun = null;

/**
 * Usage Monitor's latest report, or throws. Cached only, unless `refresh`: then the bridge asks
 * any provider that's due under Usage Monitor's adaptive schedule (it never asks sooner).
 */
async function readReport(refresh = false) {
  const bridge = `${appHome()}/mods/usage-monitor/bridge.js`;
  if (!(await fs.exists(bridge))) throw new Error("Usage Monitor isn't installed: the queue reads allowance from it.");
  let configured = null;
  try { configured = JSON.parse(await readTextFile(`${appHome()}/mods/usage-monitor/config.json`) ?? "{}").bun; } catch {}
  const candidates = [...new Set([bun, "bun", configured, `${home()}/.bun/bin/bun`, "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
    .filter(Boolean))];
  for (const candidate of candidates) {
    const started = Date.now();
    let result;
    try {
      result = await exec(candidate, refresh ? [bridge] : [bridge, "--cached"], { timeout: 45_000 });
    } catch (failure) {
      if (Date.now() - started > 2_000) throw failure;
      continue;
    }
    bun = candidate;
    if (result.code !== 0) throw new Error(`Usage Monitor's bridge failed: ${result.stderr.trim().split("\n").at(-1) ?? ""}`);
    return JSON.parse(result.stdout).report;
  }
  throw new Error("Couldn't find Bun to read Usage Monitor's readings.");
}

// --- Problems: warnings, errors and stopped jobs (see problems.js) ---

export const logPath = (id) => `${paths().logs}/${id}.log`;

/** Appends to a job's detail log. Never throws: a log that can't be written mustn't break the queue. */
async function appendLog(id, text) {
  try {
    await fs.mkdir(paths().logs, { recursive: true });
    await fs.appendFile(logPath(id), text);
  } catch (e) {
    console.warn(`usage-queue: couldn't write ${id}'s log: ${e}`);
  }
}

/** `git status` and HEAD in `cwd`, for the log; "" when there's no folder or git can't say. */
async function gitState(cwd) {
  if (!cwd || !(await fs.exists(cwd))) return "";
  try {
    const status = await exec("git", ["--no-optional-locks", "status", "--short", "--branch"], { cwd, timeout: 10_000 });
    const head = await exec("git", ["rev-parse", "HEAD"], { cwd, timeout: 10_000 });
    return [`HEAD ${head.stdout.trim()}`, status.stdout.trim(), status.code !== 0 ? status.stderr.trim() : ""].filter(Boolean).join("\n");
  } catch {
    return "";
  }
}

/**
 * Notes a problem with job `id` (null: the queue itself). `p`: { code, message, where, cwd, stderr,
 * argv, exitCode, signal }. The first time (or with a new message) it goes to history and the
 * job's log; repeats only bump count and lastAt in state.json. `fatal` makes it an `error`:
 * this step failed for good. Resolves with the new state.
 */
export async function reportProblem(id, raw, { fatal = false } = {}) {
  const now = Date.now();
  const secrets = envSecrets(globalThis.process?.env);
  // Redacted before it's kept anywhere: state.json, history and the log all show this message.
  const p = { ...raw, message: redact(raw.message, secrets) };
  const cwdExists = p.cwd ? await fs.exists(p.cwd) : null;
  const full = { ...p, cwdExists };
  let outcome = null;
  const state = await updateState((s) => {
    outcome = null; // a retried write runs this again
    if (id && !s.jobs[id]) return;
    const holder = id ? s.jobs[id] : s;
    holder.problems ??= {};
    outcome = raise(holder.problems, p, now);
    if (fatal) holder.problems[p.code].fatal = true;
  });
  if (!outcome) return state;
  if (outcome.first) {
    await record({ ...problemEvent(fatal ? "error" : "warning", id, full, outcome.entry.count, secrets) });
  }
  if (id && (outcome.first || outcome.changed)) {
    const git = await gitState(p.cwd);
    await appendLog(id, logEntry(fatal ? "error" : "warning", now, { ...full, git }, secrets));
  }
  return state;
}

/** A condition cleared: removes the problem and writes `recovered`. Resolves with the new state. */
export async function resolveProblem(id, code) {
  const now = Date.now();
  let gone = null;
  const state = await updateState((s) => {
    gone = null;
    const holder = id ? s.jobs[id] : s;
    gone = clear(holder?.problems, code, now);
    if (holder?.problems && !Object.keys(holder.problems).length) delete holder.problems;
  });
  if (!gone) return state;
  await record({ type: "recovered", job: id, code, after: gone.after, count: gone.count });
  if (id) await appendLog(id, logEntry("recovered", now, { code, after: gone.after, message: gone.message }, envSecrets(globalThis.process?.env)));
  return state;
}

/** Whether a job (or the queue, id null) has an unresolved problem with this code. */
export const hasProblem = (state, id, code) => Boolean((id ? state.jobs?.[id] : state)?.problems?.[code]);

/**
 * A launched job that isn't working any more: it moves to "needs you" (state: launched.stopped),
 * `stopped` goes to history, and the cause is logged as a fatal error. `why`: { code, reason, message }.
 */
export async function markStopped(id, launched, why, { exitCode = null, lastSeen = null } = {}) {
  const now = Date.now();
  const seen = lastSeen ?? launched.seenAt ?? launched.at;
  let marked = false;
  await updateState((s) => {
    marked = false;
    const current = s.jobs[id]?.launched;
    if (!current || current.at !== launched.at || current.stopped) return;
    current.stopped = { reason: why.reason, at: now, lastSeen: seen, ...(exitCode === null ? {} : { exitCode }) };
    marked = true;
  });
  if (!marked) return false;
  await record({ type: "stopped", job: id, reason: why.reason, ...(exitCode === null ? {} : { exitCode }), lastSeen: seen });
  await appendLog(id, logEntry("stopped", now, { reason: why.reason, exitCode, lastSeen: seen }));
  return reportProblem(id, { code: why.code, message: why.message, where: "queue liveness check", cwd: launched.folder }, { fatal: true });
}

/** Deletes logs of jobs that finished (or were deleted) more than a week ago. Resolves with the names removed. */
export async function pruneLogs(state, now = Date.now()) {
  let names = [];
  try { names = (await fs.readdir(paths().logs)).filter((n) => n.endsWith(".log")); } catch { return []; }
  const files = [];
  for (const name of names) {
    try { files.push({ id: name.slice(0, -4), mtime: (await fs.stat(`${paths().logs}/${name}`)).mtimeMs }); } catch {}
  }
  const gone = expiredLogs(files, { finishedAt: (id) => finishedAt(state.jobs?.[id]), deletedAt: state.deleted ?? {}, hasJob: (id) => Boolean(state.jobs?.[id]), now });
  for (const id of gone) await fs.unlink(logPath(id)).catch(() => {});
  return gone;
}
