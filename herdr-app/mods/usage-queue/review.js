// After a launch: the pull request and its review rounds. Pure: GitHub's answers in, the next
// step out. The queue polls GitHub itself (cheap) and messages the agent only when there's work.
//
// Only listed GitHub accounts can approve with a 👍 reaction, an approving review, or a comment
// saying "Didn't find any major issues". Your own 👍 also counts. Feedback comes only from listed
// accounts: inline review comments, change requests, and PR comments, excluding your own
// comments (the agent posts as you) and Codex's summaries and receipts.

export const MAX_ROUNDS = 3;
const PR_MODES = ["off", "review", "merge"];
const NO_ISSUES = /didn['’]t find any major issues/i;
const CODEX_SUMMARY = /codex-pull-request-review-summary/;

/** The job file's "pr": "off" (default), "review" (open a PR and address reviews), or "merge"
 *  (and merge it on trusted approval or your own 👍). */
export function prModeOf(raw) {
  return PR_MODES.includes(raw?.pr) ? raw.pr : "off";
}

const time = (s) => Date.parse(s ?? "") || 0;

/** GitHub's REST answers (reactions, issue comments, reviews, inline comments) and the PR's
 *  state, as one PR. */
export function readPR({ view, reactions, issueComments, reviews, inline }) {
  return {
    state: view?.state ?? "OPEN",
    url: view?.url ?? "",
    reactions: (reactions ?? []).map((r) => ({ content: r.content, user: r.user?.login ?? "", at: time(r.created_at) })),
    issueComments: (issueComments ?? []).map((c) => ({ id: `c${c.id}`, user: c.user?.login ?? "", body: c.body ?? "", at: time(c.created_at) })),
    reviews: (reviews ?? []).map((r) => ({ id: `r${r.id}`, user: r.user?.login ?? "", state: r.state, body: r.body ?? "", at: time(r.submitted_at) })),
    inline: (inline ?? []).map((c) => ({
      id: `i${c.id}`, user: c.user?.login ?? "", body: c.body ?? "", at: time(c.created_at),
      path: c.path ?? "", line: c.line ?? c.original_line ?? null, replyTo: c.in_reply_to_id ?? null,
    })),
  };
}

const isTrusted = (user, trusted) => trusted.some((login) => login.toLowerCase() === user.toLowerCase());
const isOwn = (user, me) => Boolean(me) && user.toLowerCase() === me.toLowerCase();

/** When the PR last got an approval from an allowed account, or 0. */
export function approvedAt(pr, me, trusted) {
  return Math.max(0,
    ...pr.reactions.filter((r) => r.content === "+1" && (isOwn(r.user, me) || isTrusted(r.user, trusted))).map((r) => r.at),
    ...pr.reviews.filter((r) => r.state === "APPROVED" && isTrusted(r.user, trusted)).map((r) => r.at),
    ...pr.issueComments.filter((c) => NO_ISSUES.test(c.body) && isTrusted(c.user, trusted)).map((c) => c.at));
}

/** Unhandled feedback from trusted accounts other than your own. */
export function newFeedback(pr, me, trusted, handled) {
  const seen = new Set(handled ?? []);
  const eligible = (x) => !seen.has(x.id) && !isOwn(x.user, me) && isTrusted(x.user, trusted);
  return [
    ...pr.inline.filter((c) => eligible(c) && !c.replyTo),
    ...pr.reviews.filter((r) => eligible(r) && r.state === "CHANGES_REQUESTED" && r.body.trim()),
    ...pr.issueComments.filter((c) => eligible(c) && !NO_ISSUES.test(c.body) && !CODEX_SUMMARY.test(c.body) && c.body.trim()),
  ].sort((a, b) => a.at - b.at);
}

/**
 * The next step for a PR under review.
 * watch: { mode: "review" | "merge", rounds, handled, sentAt } (sentAt: when the last round went
 * to the agent, or 0). agentIdle: the agent can take a message now.
 * Returns { action, items }: "merged" / "closed" (it's over), "merge" (approval in merge mode),
 * "approved" (approval in review mode), "address" (send these items as the next round),
 * "needs-you" (new feedback after the last round), or "wait".
 */
export function reviewStep(pr, watch, me, trusted, agentIdle, braked = false) {
  if (pr.state === "MERGED") return { action: "merged", items: [] };
  if (pr.state === "CLOSED") return { action: "closed", items: [] };
  if (braked) return { action: "wait", items: [] };
  const items = newFeedback(pr, me, trusted, watch.handled);
  const approved = approvedAt(pr, me, trusted);
  // Approval counts once the latest round has been sent, and when no newer feedback asks for changes.
  if (approved && approved > (watch.sentAt ?? 0) && !items.some((x) => x.at > approved)) {
    return { action: watch.mode === "merge" ? "merge" : "approved", items: [] };
  }
  if (!items.length) return { action: "wait", items: [] };
  if ((watch.rounds ?? 0) >= MAX_ROUNDS) return { action: "needs-you", items };
  return { action: agentIdle ? "address" : "wait", items };
}

/** A comment's body without HTML comments or priority badges, cut to `n` UTF-16 units. The cut
 *  never splits a surrogate pair: a lone high surrogate isn't valid UTF-8, and `hc` (Rust)
 *  refuses the whole argument ("invalid utf-8 sequence"). */
export const clip = (text, n) => {
  const t = String(text).replace(/<!--[\s\S]*?-->/g, "").replace(/\*\*<sub>.*?<\/sub>\*\*/g, "").trim();
  if (t.length <= n) return t;
  let cut = t.slice(0, n);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
};

/** The message that hands a review round to the agent. */
export function roundMessage({ round, number, url, branch, items, mode }) {
  const lines = items.map((x) => `- ${x.path ? `${x.path}${x.line ? `:${x.line}` : ""} ` : ""}(${x.user}): ${clip(x.body, 700)}`);
  return [
    `Review round ${round} of ${MAX_ROUNDS} on PR #${number} (${url}). Address these comments:`,
    ...lines,
    "",
    `Fix what's right, and reply on the PR to anything you disagree with. Commit and push to ${branch},`,
    `then comment "@codex review" on the PR. Don't merge it.${mode === "merge" ? " The queue merges it on approval from a trusted reviewer or the user's own 👍." : ""}`,
  ].join("\n");
}

/** `hc send`'s arguments for handing a round to an agent that isn't working. `--if` only knows
 *  "idle" and "working", and an agent sits at "done" after a turn until you look at it, so a
 *  "done" agent is sent to without the guard (the watcher already saw it wasn't working). */
export function sendArgs(terminal, status, message) {
  return ["send", ...(status === "idle" ? ["--if", "idle"] : []), terminal, message];
}

/** Whether a guarded `hc send` was refused because the agent had moved from "idle" to "done"
 *  (hc's own reading can be ahead of, or disagree with, the status the queue saw). A "done"
 *  agent isn't working either, so the send is retried without the guard. */
export function doneNotIdle(error) {
  return /\bis done, not idle\b/.test(String(error ?? ""));
}

/** What the launch adds to the job's prompt when a PR is wanted. */
export function prInstructions({ branch, baseBranch, mode }) {
  return [
    "",
    "---",
    `When the work is done: commit it, push branch ${branch}, and open a pull request${baseBranch ? ` against ${baseBranch}` : ""}`,
    "with `gh pr create`, with a clear title and a short summary of what changed and how you checked it.",
    `Then stop: don't merge it${mode === "merge" ? " (the queue merges it on approval from a trusted reviewer or the user's own 👍)" : ""}. Review feedback from trusted accounts will arrive here.`,
  ].join("\n");
}
