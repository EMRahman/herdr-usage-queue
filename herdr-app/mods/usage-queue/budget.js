// What the queue's GitHub checks cost an hour, from the timings in force and the jobs in flight.
// Pure: no Herdr imports, so `bun test` runs it.

import { allocationFor, classify } from "./queue.js";

const HOUR = 3_600_000;

/** GitHub's hourly limits for a signed-in user (REST requests, GraphQL points). `gh api
 *  rate_limit` gives the real ones (higher for some Enterprise accounts). */
export const GITHUB_LIMIT = { rest: 5000, graphql: 5000 };

/** Calls per check (see github.js): an open PR is `gh pr view` plus four `gh api` reads; finding a
 *  PR, checking a stopped one, and a cleanup's head check are one `gh pr` query each. */
export const CALLS = {
  openPR: { rest: 4, graphql: 1 },
  awaitingPR: { rest: 0, graphql: 1 },
  stoppedPR: { rest: 0, graphql: 1 },
  cleanup: { rest: 0, graphql: 1 },
};

/** A merged job's cleanup is retried this often while it waits (main.js CLEANUP_RETRY_MS). */
export const CLEANUP_RETRY_MS = 2 * 60_000;

const PR_DONE = new Set(["merged", "closed", "needs-you", "ended"]);
const PR_LATE = new Set(["needs-you", "ended"]);

const perHour = (calls, everyMs, count = 1) => ({
  rest: calls.rest * (HOUR / everyMs) * count,
  graphql: calls.graphql * (HOUR / everyMs) * count,
});
const add = (...loads) => loads.reduce((a, b) => ({ rest: a.rest + b.rest, graphql: a.graphql + b.graphql }), { rest: 0, graphql: 0 });

/**
 * The queue's GitHub calls an hour: now (from what it's watching) and possible (if every queued
 * job set to open a PR had one open too). Upper bounds: a cleanup waiting on you doesn't call.
 * { counts, perOpenPR, now, possible, maxOpenPRs }
 */
export function githubLoad(jobs, state, timing, limit = GITHUB_LIMIT, now = Date.now()) {
  const counts = { openPR: 0, awaitingPR: 0, stoppedPR: 0, cleanup: Object.keys(state.cleanups ?? {}).length, queuedPR: 0 };
  for (const job of jobs) {
    const w = state.jobs?.[job.id]?.launched?.pr;
    if (!w || w.mode === "off") continue;
    if (!PR_DONE.has(w.phase)) counts[w.number ? "openPR" : "awaitingPR"]++;
    else if (PR_LATE.has(w.phase) && w.number && now - (w.changedAt ?? 0) <= timing.lateForMs) counts.stoppedPR++;
  }
  for (const job of classify(jobs, state).queued) {
    const allocation = allocationFor(job, state);
    if ((allocation?.pr ?? job.pr ?? "off") !== "off") counts.queuedPR++;
  }
  const perOpenPR = perHour(CALLS.openPR, timing.prPollMs);
  const load = add(
    perHour(CALLS.openPR, timing.prPollMs, counts.openPR),
    perHour(CALLS.awaitingPR, timing.prPollMs, counts.awaitingPR),
    perHour(CALLS.stoppedPR, timing.latePollMs, counts.stoppedPR),
    perHour(CALLS.cleanup, CLEANUP_RETRY_MS, counts.cleanup),
  );
  return {
    counts,
    perOpenPR,
    now: load,
    possible: add(load, perHour(CALLS.openPR, timing.prPollMs, counts.queuedPR)),
    // Open PRs alone that would use a whole limit: REST binds first (4 calls a check to GraphQL's 1).
    maxOpenPRs: Math.floor(Math.min(limit.rest / perOpenPR.rest, limit.graphql / perOpenPR.graphql)),
  };
}

/** "4,782": thousands separated by hand (Herdr's runtime ignores toLocaleString's options). */
export function thousands(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
