import { expect, mock, test } from "bun:test";

let calls = [];
let response;
mock.module("herdr", () => ({ exec: async (_cmd, args) => {
  calls.push(args);
  return response(args);
} }));
const { fetchPR, prHead, prState } = await import("../herdr-app/mods/usage-queue/github.js");
const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const fail = { code: 1, stdout: "", stderr: "authentication failed" };

test("REST fallback preserves merged state and head, and fetches review comments", async () => {
  calls = [];
  response = (args) => args[0] === "pr" ? fail : args[1].includes("?per_page") ? ok([]) :
    ok({ state: "closed", merged_at: "2026-01-01T00:00:00Z", html_url: "https://example.com/pr/1", head: { sha: "abc" } });
  expect(await prHead("/repo", 1)).toEqual({ state: "MERGED", url: "https://example.com/pr/1", headRefOid: "abc" });
  expect(await prState("/repo", 1)).toBe("MERGED");
  expect((await fetchPR("/repo", 1)).state).toBe("MERGED");
  expect(calls.some((args) => args[1] === "repos/{owner}/{repo}/pulls/1")).toBe(true);
});

test("reports both errors if REST also fails", async () => {
  response = () => fail;
  await expect(prState("/repo", 1)).rejects.toThrow("REST fallback");
});

test("a failed gh says why: the missing folder, the exit code, a signal", async () => {
  const { GhError } = await import("../herdr-app/mods/usage-queue/github.js");
  response = () => { throw new Error("cannot run gh"); };
  const gone = await prState("/definitely/not/here", 1).catch((e) => e);
  expect(gone.message).toContain("working folder /definitely/not/here doesn't exist");
  expect(gone).toMatchObject({ cwdExists: false, cwd: "/definitely/not/here" });
  expect(gone.argv[0]).toBe("gh");

  response = () => ({ code: 4, stdout: "", stderr: "line1\nHTTP 401" });
  const exited = await prState("/tmp", 1).catch((e) => e);
  expect(exited.message).toContain("exited with code 4: HTTP 401");
  expect(exited).toMatchObject({ exitCode: 4, cwdExists: true, stderr: "line1\nHTTP 401" });

  response = () => ({ code: null, signal: "SIGTERM", stdout: "", stderr: "" });
  expect((await prState("/tmp", 1).catch((e) => e)).message).toContain("killed by SIGTERM");
  expect(new GhError(["pr"], null, { cause: "x" })).toBeInstanceOf(Error);
});
