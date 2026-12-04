import { expect, test } from "bun:test";
import { sidebarLaunch } from "../herdr-app/mods/usage-queue/sidebar.js";

test("an approved review-mode PR stays actionable until it is merged or marked finished", () => {
  const url = "https://example.com/org/repo/pull/42";
  const launched = { pr: { mode: "review", phase: "approved", number: 42, url } };
  const status = () => "idle";
  expect(sidebarLaunch({ launched }, status)).toEqual({ group: "needsYou", text: "Merge PR #42", prUrl: url });
  expect(sidebarLaunch({ launched: { ...launched, markedFinishedAt: 1 } }, status).group).toBe("completed");
  launched.pr.phase = "merged";
  expect(sidebarLaunch({ launched }, status)).toEqual({ group: "completed", text: "Merged #42" });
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
