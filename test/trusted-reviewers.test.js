import { expect, test } from "bun:test";
import { trustedReviewersOf } from "../herdr-app/mods/usage-queue/trusted-reviewers.js";

test("a missing setting trusts the Codex GitHub reviewer by default", () => {
  expect(trustedReviewersOf({ jobs: {} })).toEqual(["chatgpt-codex-connector[bot]"]);
});

test("an explicit empty list overrides the default", () => {
  expect(trustedReviewersOf({ trustedReviewers: [] })).toEqual([]);
});

test("saved logins are trimmed and deduplicated case-insensitively with bot suffixes intact", () => {
  expect(trustedReviewersOf({ trustedReviewers: [" Alice ", "alice", "", "app[bot]", null] })).toEqual(["alice", "app[bot]"]);
});
