import { expect, test } from "bun:test";
import { completionOrder, queuedStatus, sidebarLaunch, unblockedText } from "../herdr-app/mods/usage-queue/sidebar.js";

test("the next Auto check requires an eligible scheduled job, with distinct holds and manual readiness", () => {
  const eligible = { allocation: { auto: true }, judgement: { light: "green" }, due: true };
  const label = (overrides) => queuedStatus({ ...eligible, ...overrides }).text;
  expect(label()).toBe("Next Auto check");
  expect(label({ due: false })).toBe("Auto · queued behind another job");
  expect(label({ paused: true })).toBe("Auto paused");
  expect(label({ holder: { title: "Running job" } })).toBe("Auto · slot occupied");
  expect(label({ poolBusy: true })).toBe("Auto · pool busy");
  expect(label({ settling: true })).toBe("Auto · pool settling");
  expect(label({ judgement: { light: "red", headroom: 0 } })).toBe("Auto · at reserve");
  expect(label({ judgement: { light: "red", headroom: 2 } })).toBe("Auto · below launch headroom");
  expect(label({ judgement: { light: "red", headroom: 0, reading: "stale" } })).toBe("Auto · allowance unavailable");
  expect(label({ allocation: { auto: false }, paused: true, holder: { title: "Running job" } })).toBe("Ready to launch manually");
  expect(label({ allocation: null })).toBe("Needs allocation");
  const wait = { job: { title: "long-missing-prerequisite-id" }, label: "Missing prerequisite", why: "isn't in the queue" };
  expect(label({ wait })).toBe("Missing prerequisite · long-missing-prerequisite-id");
});

test("an approved review-mode PR stays actionable until it is merged or marked finished", () => {
  const url = "https://example.com/org/repo/pull/42";
  const launched = { pr: { mode: "review", phase: "approved", number: 42, url } };
  const status = () => "idle";
  expect(sidebarLaunch({ launched }, status)).toEqual({ group: "needsYou", text: "Merge PR #42", prUrl: url });
  expect(sidebarLaunch({ launched: { ...launched, markedFinishedAt: 1 } }, status).group).toBe("completed");
  launched.pr.phase = "merged";
  expect(sidebarLaunch({ launched }, status)).toEqual({ group: "completed", text: "Merged #42", at: null });
});

test("completion history uses finish time and keeps undated jobs in launch order at the end", () => {
  const entries = [
    { at: 40, pr: { mode: "review", phase: "merged", number: 41 } },
    { at: 30, finishedAt: 50 },
    { at: 20, pr: { mode: "review", phase: "merged", number: 42, changedAt: 70 } },
    { at: 10, markedFinishedAt: 60, pr: { mode: "review", phase: "approved", number: 43 } },
    { at: 5, pr: { mode: "review", phase: "merged", number: 44 } },
  ].map((launched) => ({ launched }));
  const rows = entries.map((entry) => ({ launch: sidebarLaunch(entry, () => { throw new Error("No live agent needed"); }) }));
  expect(completionOrder(rows).map(({ launch }) => launch.text)).toEqual([
    "Merged #42", "Marked finished", "Agent finished", "Merged #41", "Merged #44",
  ]);
  expect(entries.slice(1, 4).map(unblockedText)).toEqual([
    "Unblocked · agent finished", "Unblocked by PR #42", "Unblocked · marked finished",
  ]);
});

test("only completed launches appear in the archive", () => {
  const archived = { at: 10, finishedAt: 20, archivedAt: 30 };
  expect(sidebarLaunch({ launched: archived }, () => "idle")).toEqual({
    group: "archived", text: "Agent finished", at: 20,
  });
  expect(sidebarLaunch({ launched: { ...archived, finishedAt: undefined } }, () => "working").group).toBe("running");
});

test("active work, an allowance pause and passive review have distinct sidebar states", () => {
  const url = "https://example.com/org/repo/pull/43";
  const launched = { pr: { mode: "merge", phase: "in-review", number: 43, url } };
  expect(sidebarLaunch({ launched }, () => "working")).toEqual({ group: "running", text: "Running" });
  expect(sidebarLaunch({ launched }, () => "idle")).toEqual({ group: "pending", text: "PR #43 in review" });
  expect(sidebarLaunch({ launched: { ...launched, braked: { stopped: true } } }, () => "idle"))
    .toEqual({ group: "pending", text: "Allowance paused" });
  launched.pr.phase = "needs-you";
  expect(sidebarLaunch({ launched }, () => "idle")).toEqual({ group: "needsYou", text: "Check PR #43", prUrl: url });
});
