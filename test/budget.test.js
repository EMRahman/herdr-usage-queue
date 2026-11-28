import { describe, expect, test } from "bun:test";
import { githubLoad, thousands } from "../herdr-app/mods/usage-queue/budget.js";
import { timingOf } from "../herdr-app/mods/usage-queue/timing.js";

const NOW = 100 * 3_600_000;
const pr = (phase, number = 7, changedAt = NOW) => ({ launched: { hash: "x", pr: { mode: "review", phase, number, changedAt } } });

describe("githubLoad", () => {
  const jobs = ["open", "awaiting", "stopped", "old-stopped", "merged", "queued", "queued-off"].map((id) => ({ id, hash: id, pr: "off" }));
  const state = {
    cleanups: { b: {} },
    jobs: {
      open: { ...pr("in-review"), approval: { hash: "open", route: {} } },
      awaiting: { ...pr("working", null), approval: { hash: "awaiting", route: {} } },
      stopped: { ...pr("needs-you", 3, NOW - 3_600_000), approval: { hash: "stopped", route: {} } },
      "old-stopped": { ...pr("ended", 4, NOW - 13 * 3_600_000), approval: { hash: "old-stopped", route: {} } },
      merged: { ...pr("merged"), approval: { hash: "merged", route: {} } },
      queued: { approval: { hash: "queued", route: {}, pr: "merge" } },
      "queued-off": { approval: { hash: "queued-off", route: {} } },
    },
  };
  // Launched entries count as launched only for their own version.
  for (const id of ["open", "awaiting", "stopped", "old-stopped", "merged"]) state.jobs[id].launched.hash = id;

  test("counts what the queue is watching, and queued jobs that will open a PR", () => {
    expect(githubLoad(jobs, state, timingOf({}), undefined, NOW).counts)
      .toEqual({ openPR: 1, awaitingPR: 1, stoppedPR: 1, cleanup: 1, queuedPR: 1 });
  });

  test("calls an hour follow the timings", () => {
    const g = githubLoad(jobs, state, timingOf({}), undefined, NOW);
    // Open PR every 30 s: 120 checks × (4 REST + 1 GraphQL). Awaiting: 120. Stopped every 1 m: 60. Cleanup every 2 m: 30.
    expect(g.now).toEqual({ rest: 480, graphql: 120 + 120 + 60 + 30 });
    expect(g.possible).toEqual({ rest: 960, graphql: 450 });
    expect(g.maxOpenPRs).toBe(10);

    const slower = githubLoad(jobs, state, timingOf({ timing: { prPollMs: 120_000 } }), undefined, NOW);
    expect(slower.perOpenPR).toEqual({ rest: 120, graphql: 30 });
    expect(slower.maxOpenPRs).toBe(41);
  });
});

test("thousands", () => {
  expect([0, 999, 4782, 1234567].map(thousands)).toEqual(["0", "999", "4,782", "1,234,567"]);
});
