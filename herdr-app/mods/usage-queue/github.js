// GitHub through the `gh` CLI, run in a job's worktree (gh finds the repo from its remote).

import * as fs from "fs/promises";
import { exec } from "herdr";
import { readPR } from "./review.js";

/** A gh call that failed, with what went wrong: `cwdExists`, `exitCode`, `signal`, `stderr`, `argv`. */
export class GhError extends Error {
  constructor(args, cwd, detail) {
    const argv = ["gh", ...args];
    super(`${argv.slice(0, 3).join(" ")}: ${detail.cause}`);
    this.name = "GhError";
    Object.assign(this, { argv, cwd: cwd ?? null, cwdExists: detail.cwdExists, exitCode: detail.exitCode ?? null,
      signal: detail.signal ?? null, stderr: detail.stderr ?? "" });
  }
}

/** Why a gh call failed, in words: the folder's gone, it couldn't start, a signal ended it, or its exit code and last line. */
export function ghCause({ cwd, cwdExists, spawnError, exitCode, signal, stderr }) {
  if (cwd && !cwdExists) return `its working folder ${cwd} doesn't exist`;
  if (spawnError) return `couldn't run gh (${spawnError})`;
  const last = String(stderr ?? "").trim().split("\n").at(-1) ?? "";
  if (signal) return `killed by ${signal}${last ? `: ${last}` : ""}`;
  return `exited with code ${exitCode}${last ? `: ${last}` : ""}`;
}

async function gh(cwd, args, timeout = 60_000) {
  let r, spawnError = null;
  try {
    r = await exec("gh", args, { ...(cwd ? { cwd } : {}), timeout });
  } catch (e) {
    spawnError = String(e?.message ?? e);
  }
  r ??= { code: null, stdout: "", stderr: "" };
  const ok = !spawnError && r.code === 0;
  // Only a failure asks whether the folder is there: that's the usual reason gh can't start.
  const cwdExists = ok || !cwd ? true : await fs.exists(cwd);
  const detail = { cwd, cwdExists, spawnError, exitCode: r.code, signal: r.signal ?? null, stderr: r.stderr ?? "" };
  return { ok, out: r.stdout, err: r.stderr.trim().split("\n").at(-1) ?? "", cause: ok ? "" : ghCause(detail), detail };
}

async function json(cwd, args) {
  const r = await gh(cwd, args);
  if (!r.ok) throw new GhError(args, cwd, { ...r.detail, cause: r.cause });
  return JSON.parse(r.out || "null");
}

// GraphQL can fail even when REST authentication works. Preserve GitHub's merged
// state explicitly: REST reports merged pull requests as closed.
function restView(pr) {
  return { state: pr.merged_at ? "MERGED" : pr.state.toUpperCase(), url: pr.html_url,
    headRefOid: pr.head?.sha, mergedAt: pr.merged_at };
}

const mergeTime = (view) => Date.parse(view?.mergedAt ?? "") || null;

async function viewPR(cwd, number, fields) {
  try {
    return await json(cwd, ["pr", "view", String(number), "--json", fields]);
  } catch (primary) {
    try {
      return restView(await json(cwd, ["api", `repos/{owner}/{repo}/pulls/${number}`]));
    } catch (fallback) {
      // Keeps the cause (folder gone, exit code, stderr) of the first failure for whoever logs it.
      throw Object.assign(new GhError(primary.argv?.slice(1) ?? [], cwd, { ...primary, cause: primary.message }),
        { message: `${primary.message}; REST fallback: ${fallback.message}` });
    }
  }
}

let login = null;

/** Your GitHub login: the agent posts as you, so your comments aren't review feedback. */
export async function myLogin(cwd) {
  login ??= (await json(cwd, ["api", "user"]))?.login ?? null;
  return login;
}

/** The PR opened from this branch, or null. */
export async function findPR(cwd, branch) {
  const list = await json(cwd, ["pr", "list", "--head", branch, "--state", "all", "--json", "number,url,state", "--limit", "1"]);
  return list?.[0] ?? null;
}

/** The PR's state, reactions, comments and reviews. */
export async function fetchPR(cwd, number) {
  const api = (path) => json(cwd, ["api", `repos/{owner}/{repo}/${path}?per_page=100`]);
  const [view, reactions, issueComments, reviews, inline] = await Promise.all([
    viewPR(cwd, number, "state,url,mergedAt"),
    api(`issues/${number}/reactions`),
    api(`issues/${number}/comments`),
    api(`pulls/${number}/reviews`),
    api(`pulls/${number}/comments`),
  ]);
  return { ...readPR({ view, reactions, issueComments, reviews, inline }), mergedAt: mergeTime(view) };
}

/** The PR's state and when it merged, without fetching reviews. */
export async function prResolution(cwd, number) {
  const view = await viewPR(cwd, number, "state,mergedAt");
  return { state: view?.state ?? "OPEN", mergedAt: mergeTime(view) };
}

/** The PR's state and head commit: { state, headRefOid }. */
export async function prHead(cwd, number) {
  return (await viewPR(cwd, number, "state,headRefOid")) ?? {};
}

/** Your hourly limits now: { rest, graphql }, each { limit, remaining, used, reset (s) }. Asking
 *  doesn't count against them. */
export async function rateLimit() {
  const r = await gh(undefined, ["api", "rate_limit"], 20_000);
  if (!r.ok) throw new Error(`gh api rate_limit: ${r.cause}`);
  const { resources } = JSON.parse(r.out);
  return { rest: resources.core, graphql: resources.graphql };
}

/** Merges the PR the way the repo allows: squash, else a merge commit, else rebase. */
export async function mergePR(cwd, number) {
  const repo = await json(cwd, ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]);
  const how = repo?.squashMergeAllowed ? "--squash" : repo?.mergeCommitAllowed ? "--merge" : "--rebase";
  const r = await gh(cwd, ["pr", "merge", String(number), how], 120_000);
  if (!r.ok) throw new GhError(["pr", "merge", String(number), how], cwd, { ...r.detail, cause: r.cause });
  return how.slice(2);
}
