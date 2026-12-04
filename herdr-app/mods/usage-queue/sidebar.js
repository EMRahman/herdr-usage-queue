import { isFinished, STARTING_MS } from "./queue.js";

const prNumber = (pr) => pr?.number ? ` #${pr.number}` : "";

/** A launched job's place in the sidebar and the state shown on its row. Read the live
 * agent only when the saved launch and PR state don't already tell us what to show. */
export function sidebarLaunch(entry, agentStatus, now = Date.now()) {
  const run = entry.launched;
  const pr = run.pr;
  const number = prNumber(pr);
  const needsYou = (text) => ({ group: "needsYou", text, prUrl: pr?.url });

  if (isFinished(entry)) {
    const text = run.markedFinishedAt ? "Marked finished" : pr?.phase === "merged" ? `Merged${number}` : "Finished";
    return { group: "completed", text };
  }
  if (pr?.phase === "approved" && pr.mode === "review") return needsYou(`Merge PR${number}`);
  if (pr?.phase === "needs-you") return needsYou(`Check PR${number}`);
  if (pr?.phase === "closed") return needsYou(`PR${number} closed`);
  if (run.stopped) return needsYou("Agent stopped");
  if (run.braked) {
    if (run.braked.error && run.braked.attempts >= 2 && !run.braked.stopped) return needsYou("Brake failed");
    return { group: "pending", text: "Allowance paused" };
  }

  const status = agentStatus(run);
  if (status === "working") return { group: "running", text: "Running" };
  if (status === "blocked") return needsYou("Agent blocked");
  if (pr?.phase === "ended") return { group: "pending", text: "PR watch stopped" };
  if (pr?.number) return { group: "pending", text: `PR${number} in review` };
  if (pr?.goneNoted || pr?.idleNoted) return needsYou("PR not opened");
  if (!status && now - (run.resumedAt ?? run.at) < STARTING_MS) return { group: "running", text: "Starting" };
  return { group: "pending", text: status ? "Agent idle" : "Agent unavailable" };
}
