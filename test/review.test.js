import { describe, expect, test } from "bun:test";
import {
  approvedAt, clip, newFeedback, prInstructions, prModeOf, readPR, reviewStep, roundMessage, sendArgs, doneNotIdle,
} from "../herdr-app/mods/usage-queue/review.js";

import { DEFAULT_TRUSTED_REVIEWERS } from "../herdr-app/mods/usage-queue/trusted-reviewers.js";

const ME = "EMRahman";
const TRUSTED = DEFAULT_TRUSTED_REVIEWERS;
const BOT = "chatgpt-codex-connector[bot]";
const T = (m) => `2026-11-27T10:${String(m).padStart(2, "0")}:00Z`;
const at = (m) => Date.parse(T(m));

// Shaped like GitHub's REST answers, as seen on a real PR reviewed by Codex.
const pr = (extra = {}) => readPR({
  view: { state: "OPEN", url: "https://github.com/o/r/pull/7" },
  reactions: [],
  issueComments: [
    { id: 1, user: { login: BOT }, created_at: T(1), body: "<!-- codex-pull-request-review-summary --> summary" },
  ],
  reviews: [{ id: 2, user: { login: BOT }, state: "COMMENTED", submitted_at: T(3), body: "### 💡 Codex Review\nHere are some automated review suggestions" }],
  inline: [
    { id: 3, user: { login: BOT }, created_at: T(3), path: "src/a.ts", line: 12, body: "**<sub><sub>P2</sub></sub>** Handle the empty list" },
    { id: 4, user: { login: ME }, created_at: T(5), path: "src/a.ts", line: 12, in_reply_to_id: 3, body: "Fixed" },
  ],
  ...extra,
});

describe("reviewStep", () => {
  const watch = (extra = {}) => ({ mode: "merge", rounds: 0, handled: [], sentAt: 0, ...extra });

  test("Codex's inline comments make the first round; its summary and your replies don't count", () => {
    const step = reviewStep(pr(), watch(), ME, TRUSTED, true);
    expect(step.action).toBe("address");
    expect(step.items.map((x) => x.id)).toEqual(["i3"]);
  });

  test("waits while the agent is busy", () => {
    expect(reviewStep(pr(), watch(), ME, TRUSTED, false).action).toBe("wait");
  });

  test("a brake holds review rounds and automation while still recognizing a merge", () => {
    expect(reviewStep(pr(), watch(), ME, TRUSTED, true, true).action).toBe("wait");
    expect(reviewStep(pr(), watch({ rounds: 3 }), ME, TRUSTED, true, true).action).toBe("wait");
    expect(reviewStep(pr({ view: { state: "MERGED" } }), watch(), ME, TRUSTED, true, true).action).toBe("merged");
  });

  test("handled comments aren't sent again", () => {
    expect(reviewStep(pr(), watch({ rounds: 1, handled: ["i3"], sentAt: at(4) }), ME, TRUSTED, true).action).toBe("wait");
  });

  test("a 👍 after the round merges; in review mode it's only approved", () => {
    const thumbs = pr({ reactions: [{ content: "+1", user: { login: BOT }, created_at: T(9) }] });
    const w = watch({ rounds: 1, handled: ["i3"], sentAt: at(4) });
    expect(reviewStep(thumbs, w, ME, TRUSTED, true).action).toBe("merge");
    expect(reviewStep(thumbs, { ...w, mode: "review" }, ME, TRUSTED, true).action).toBe("approved");
  });

  test("Codex's \"Didn't find any major issues\" receipt counts as a 👍", () => {
    const receipt = pr({ issueComments: [
      { id: 9, user: { login: BOT }, created_at: T(9), body: "<!-- codex-review-receipt:v1 --> Codex Review: Didn't find any major issues. Swish!" },
    ] });
    expect(approvedAt(receipt, ME, TRUSTED)).toBe(at(9));
    expect(reviewStep(receipt, watch({ rounds: 1, handled: ["i3"], sentAt: at(4) }), ME, TRUSTED, true).action).toBe("merge");
  });

  test("a 👍 from before the latest round doesn't count", () => {
    const old = pr({ reactions: [{ content: "+1", user: { login: BOT }, created_at: T(2) }] });
    expect(reviewStep(old, watch({ rounds: 1, handled: ["i3"], sentAt: at(4) }), ME, TRUSTED, true).action).toBe("wait");
  });

  test("new feedback after the third round goes to you", () => {
    expect(reviewStep(pr(), watch({ rounds: 3 }), ME, TRUSTED, true).action).toBe("needs-you");
  });

  test("merged or closed on GitHub ends it", () => {
    expect(reviewStep(pr({ view: { state: "MERGED" } }), watch(), ME, TRUSTED, true).action).toBe("merged");
    expect(reviewStep(pr({ view: { state: "CLOSED" } }), watch(), ME, TRUSTED, true).action).toBe("closed");
  });

  test("a custom list matches change requests and PR comments case-insensitively", () => {
    const p = pr({
      reviews: [{ id: 5, user: { login: "alice" }, state: "CHANGES_REQUESTED", submitted_at: T(6), body: "Please add tests" }],
      issueComments: [{ id: 6, user: { login: "bob" }, created_at: T(7), body: "Rename this?" }],
    });
    expect(newFeedback(p, ME, ["ALICE", "bob"], ["i3"]).map((x) => x.id)).toEqual(["r5", "c6"]);
  });

  test("a stranger's reaction, approving review and receipt cannot approve", () => {
    const stranger = { login: "stranger" };
    const p = pr({
      reactions: [{ content: "+1", user: stranger, created_at: T(6) }],
      reviews: [{ id: 5, user: stranger, state: "APPROVED", submitted_at: T(7) }],
      issueComments: [{ id: 6, user: stranger, created_at: T(8), body: "Didn't find any major issues" }],
      inline: [],
    });
    expect(approvedAt(p, ME, TRUSTED)).toBe(0);
    expect(reviewStep(p, watch(), ME, TRUSTED, true)).toEqual({ action: "wait", items: [] });
  });

  test("a stranger's PR comment, inline comment and change request are not feedback", () => {
    const stranger = { login: "stranger" };
    const p = pr({
      reactions: [{ content: "+1", user: { login: BOT.toUpperCase() }, created_at: T(6) }],
      reviews: [{ id: 5, user: stranger, state: "CHANGES_REQUESTED", submitted_at: T(7), body: "Please add tests" }],
      issueComments: [{ id: 6, user: stranger, created_at: T(8), body: "Rename this?" }],
      inline: [{ id: 7, user: stranger, created_at: T(9), path: "src/a.ts", line: 12, body: "Change this line" }],
    });
    expect(newFeedback(p, ME, TRUSTED, [])).toEqual([]);
    expect(reviewStep(p, watch(), ME, TRUSTED, true).action).toBe("merge");
  });

  test("your own thumbs-up approves and your comments stay excluded even if you are listed", () => {
    const own = { login: ME.toLowerCase() };
    const p = pr({
      reactions: [{ content: "+1", user: own, created_at: T(6) }],
      reviews: [{ id: 5, user: own, state: "CHANGES_REQUESTED", submitted_at: T(7), body: "My review" }],
      issueComments: [{ id: 6, user: own, created_at: T(8), body: "My comment" }],
      inline: [{ id: 7, user: own, created_at: T(9), body: "My inline comment" }],
    });
    expect(reviewStep(p, watch(), ME, TRUSTED, true).action).toBe("merge");
    expect(newFeedback(p, ME, [own.login], [])).toEqual([]);
  });

  test("a custom reviewer can approve with a GitHub review", () => {
    const p = pr({ reviews: [{ id: 5, user: { login: "Alice" }, state: "APPROVED", submitted_at: T(7) }] });
    expect(reviewStep(p, watch(), ME, ["alice"], true).action).toBe("merge");
  });

  test("an empty list leaves only your own thumbs-up and sends no feedback", () => {
    const own = { login: ME };
    const p = pr({
      reactions: [{ content: "+1", user: { login: BOT }, created_at: T(6) }],
      reviews: [{ id: 5, user: own, state: "APPROVED", submitted_at: T(7) }],
      issueComments: [{ id: 6, user: own, created_at: T(8), body: "Didn't find any major issues" }],
    });
    expect(reviewStep(p, watch(), ME, [], true)).toEqual({ action: "wait", items: [] });
    p.reactions.push({ content: "+1", user: ME, at: at(9) });
    expect(reviewStep(p, watch(), ME, [], true).action).toBe("merge");
  });
});

describe("messages", () => {
  test("a round lists each comment with where it is, cleaned of Codex's badges", () => {
    const items = newFeedback(pr(), ME, TRUSTED, []);
    const m = roundMessage({ round: 1, number: 7, url: "u", branch: "queue/x", items, mode: "merge" });
    expect(m).toContain("Review round 1 of 3 on PR #7");
    expect(m).toContain(`- src/a.ts:12 (${BOT}): Handle the empty list`);
    expect(m).toContain('comment "@codex review"');
    expect(m).toContain("Don't merge it");
  });

  test("the launch's PR instructions", () => {
    const text = prInstructions({ branch: "queue/x", baseBranch: "main", mode: "review" });
    expect(text).toContain("push branch queue/x");
    expect(text).toContain("against main");
  });

  test("the job file's pr mode", () => {
    expect(prModeOf({})).toBe("off");
    expect(prModeOf({ pr: "merge" })).toBe("merge");
    expect(prModeOf({ pr: "yes" })).toBe("off");
  });
});

const lone = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe("clip", () => {
  test("short text is left whole, long text is cut with an ellipsis", () => {
    expect(clip("hello", 10)).toBe("hello");
    expect(clip("abcdefghij", 4)).toBe("abcd…");
  });

  test("a cut that would land inside an emoji drops the half emoji", () => {
    expect(clip("ab👎cd", 3)).toBe("ab…");
    expect(clip("ab👎cd", 4)).toBe("ab👎…");
    expect(clip("ab👎cd", 2)).toBe("ab…");
  });

  test("Codex's 'React with 👍 / 👎' footer cut at 700 stays valid UTF-8", () => {
    const tail = "Useful? React with 👍 / 👎.";
    const body = "x".repeat(700 - tail.indexOf("👎") - 1) + tail;
    expect(body.charCodeAt(699)).toBe(0xd83d);
    const out = clip(body, 700);
    expect(lone(out)).toBe(false);
    expect(out.endsWith("👍 / …")).toBe(true);
    expect(Buffer.from(out, "utf8").toString("utf8")).toBe(out);
  });

  test("no cut point ever leaves a lone surrogate", () => {
    const s = "a👍b😀😀c🎉".repeat(3);
    for (let n = 0; n <= s.length; n++) expect(lone(clip(s, n))).toBe(false);
  });

  test("roundMessage clips long emoji-laden bodies safely", () => {
    const body = "x".repeat(699) + "👎 trailing";
    const m = roundMessage({ round: 1, number: 7, url: "u", branch: "b", items: [{ user: "u", body }], mode: "merge" });
    expect(lone(m)).toBe(false);
  });
});

describe("sendArgs", () => {
  test("an idle agent is sent to only while it's still idle", () => {
    expect(sendArgs("t40", "idle", "hi")).toEqual(["send", "--if", "idle", "t40", "hi"]);
  });

  test("a done agent (after a turn, unseen) is sent to: hc's --if has no \"done\"", () => {
    expect(sendArgs("t40", "done", "hi")).toEqual(["send", "t40", "hi"]);
  });
});

describe("doneNotIdle", () => {
  test("spots hc refusing a guarded send because the agent is done", () => {
    expect(doneNotIdle("t81 is done, not idle")).toBe(true);
  });

  test("leaves other failures alone", () => {
    expect(doneNotIdle("t81 is working, not idle")).toBe(false);
    expect(doneNotIdle("no such terminal: t81")).toBe(false);
    expect(doneNotIdle(undefined)).toBe(false);
  });
});
