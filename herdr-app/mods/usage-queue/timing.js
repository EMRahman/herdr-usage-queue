// How often the queue checks things, and how long it keeps at them: the defaults, the choices
// Settings offers, and what's in force (state.timing over the defaults).
// Pure: no Herdr imports, so `bun test` runs it.

const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;

/** Each timing: its label in Settings, what it does, its default and the choices offered. */
export const TIMING = {
  pollMs: {
    label: "Check allowance every",
    text: "How often the queue reads allowance, brakes jobs at the reserve, and launches Auto jobs.",
    def: M, choices: [30 * S, M, 2 * M, 5 * M],
  },
  settleMs: {
    label: "Space launches on one subscription by",
    text: "Readings lag behind use, so after a launch the queue waits this long (or until that job finishes and a newer reading arrives) before launching or resuming another on the same subscription.",
    def: 10 * M, choices: [5 * M, 10 * M, 15 * M, 30 * M],
  },
  prPollMs: {
    label: "Check open PRs every",
    text: "How often a job's PR is checked on GitHub for review comments, a 👍 and a merge.",
    def: 30 * S, choices: [30 * S, M, 2 * M, 5 * M],
  },
  watchForMs: {
    label: "Stop watching a quiet job after",
    text: "A PR with nothing happening for this long is handed to you, and a job without a PR stops being watched for its agent finishing.",
    def: D, choices: [12 * H, D, 3 * D, 7 * D],
  },
  latePollMs: {
    label: "Check stopped PRs every",
    text: "A PR the queue stopped working on (it needs you, or went quiet) is still checked for a merge, so jobs waiting on it start when you merge it.",
    def: M, choices: [M, 5 * M, 10 * M, 30 * M],
  },
  lateForMs: {
    label: "Keep checking stopped PRs for",
    text: "After this long without a change, a stopped PR isn't checked any more. Mark it finished to let jobs waiting on it go.",
    def: 12 * H, choices: [12 * H, D, 3 * D, 7 * D, 14 * D],
  },
  cleanupForMs: {
    label: "Give up tidying a merged job after",
    text: "A merged job's worktree and branch wait while you have files there or its space open. After this long the queue stops trying and tells you.",
    def: 7 * D, choices: [D, 3 * D, 7 * D, 14 * D],
  },
};

/** The timings in force, in ms: the defaults, with any figure saved in Settings (state.timing)
 *  within its choices' range over them. */
export function timingOf(state) {
  const saved = state?.timing ?? {};
  return Object.fromEntries(Object.entries(TIMING).map(([key, { def, choices }]) => {
    const ms = saved[key];
    const ok = Number.isFinite(ms) && ms >= Math.min(...choices) && ms <= Math.max(...choices);
    return [key, ok ? ms : def];
  }));
}

/** "30s", "1m", "12h", "1d", "1w", "2w": a choice's label. */
export function shortDuration(ms) {
  if (ms % (7 * D) === 0) return `${ms / (7 * D)}w`;
  if (ms % D === 0) return `${ms / D}d`;
  if (ms % H === 0) return `${ms / H}h`;
  if (ms % M === 0) return `${ms / M}m`;
  return `${Math.round(ms / S)}s`;
}
