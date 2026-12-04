import { isFinished, STARTING_MS } from "./queue.js";

const prNumber = (pr) => pr?.number ? ` #${pr.number}` : "";

/** The current reason a queued job is held, shared by its row and map card. */
export function queuedStatus({ allocation, wait, judgement, operation, paused, holder, poolBusy, settling, due }) {
  const status = (text, tip = text, tone = "dim") => ({ text, tip, tone });
  if (operation) return status(operation, operation, "working");
  if (wait) return status(`${wait.label} · ${wait.job.title}`, `Waits for ${wait.job.title}, which ${wait.why}.`);
  if (!allocation) return status("Needs allocation");
  if (allocation.auto && paused) return status("Auto paused");
  if (judgement.light === "red") {
    const reason = !judgement.reading && Number.isFinite(judgement.headroom)
      ? judgement.headroom > 0 ? "Below launch headroom" : "At reserve"
      : "Allowance unavailable";
    return status(allocation.auto ? `Auto · ${reason.toLowerCase()}` : reason, judgement.reason);
  }
  if (!allocation.auto) return status("Ready to launch manually", judgement.reason, judgement.light);
  if (holder) return status("Auto · slot occupied", `Waiting for ${holder.title} to free its Auto slot.`);
  if (poolBusy) return status("Auto · pool busy", "A launch or brake operation is in progress on this allowance pool.");
  if (settling) return status("Auto · pool settling", "Waiting for the allowance reading to catch up after a launch or resume.");
  if (due) return status("Next Auto check", "Eligible at the next Auto check.", "accent");
  return status("Auto · queued behind another job", "A higher-priority job is ahead for this allowance pool or Auto slot.");
}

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
