---
name: usage-queue
description: Queue coding-agent jobs in Herdr's Usage Queue to run later, when a subscription has allowance to spare, and check on queued jobs. Use when the user says /usage-queue or /uq, asks to add something to their usage queue or queue, to queue, defer or backlog work, "do this when there's allowance", to split work into follow-up jobs or PRs to run in order, or asks what's in the queue or how a queued job is going.
---

# Usage Queue

Usage Queue (a Herdr app mod) holds jobs: a prompt, a repo, and which agents may do it. When
the user allocates a job (size, agent, model, effort) and launches it, or turns on Auto, the
queue starts a fresh agent in a new git worktree from the repo's latest on its remote, and can
open and shepherd a PR.

**You queue; the user allocates and launches.** A job you add appears in the queue as
"Needs allocation" and does nothing until the user acts on it in Herdr. Say so when you report
back. The one exception: if the user explicitly asks you to allocate the job too, add it with
`--allocate` (and `--model` and `--effort`). If they've turned on "Let agents allocate jobs" in
Usage Queue's Settings, the queue saves that allocation itself; otherwise it still needs
allocating. `add` says which.

## As a command

`/usage-queue <request>` or `/uq <request>` (in Codex, `$usage-queue` or `$uq`). The text after
it is the request:

- work to queue, e.g. `/uq fix the flaky auth test and open a PR` (use this conversation for
  context when writing the prompt);
- nothing, `status`, or "how's the queue?": run `status` (no id; the summary) and reply in at
  most about 5 lines, starting with a one-line verdict that includes allowance: whether queued
  work can launch now (e.g. "One PR needs you; two working; Claude has allowance, Codex is at
  its reserve." or "…; allowance unknown, so Auto may not launch."). Name what needs the user
  and what to do, with the PR link. Phones read this, so keep it short;
- `list`, or "show me everything": run `list` (`list --all` to include jobs finished more than
  2 days ago) and summarise, including each allocated job's agent, model and effort (thinking
  level);
- `status <id>`: run `status <id>` and summarise.

## The command

```sh
{{cli}} <command> [options]
```

Always use it rather than writing job files by hand: it checks the job the way the queue reads
it, refuses a job that would never launch, and writes the file atomically.

| Command | Does |
|---|---|
| `add --prompt "…" --title "…"` | Queue a job. Prints its id. |
| `status` (or `summary`) | The queue at a glance: counts, allowance per agent, unfinished jobs most urgent first, done today |
| `list [--all]` | Every job, where it is, when, and its model and effort (`--all`: also those done over 2 days ago) |
| `status <id>` | One job: allocation, launch, PR, recent history |
| `validate [<id>…]` | Check job files (all by default) |

Add `--json` to any command for machine-readable output. Exit code 1 means errors, 2 bad usage.

### add options

- `--prompt "…"`, `--prompt-file plan.md`, or `--prompt -` (stdin; best for long prompts, via a
  heredoc).
- `--title "…"`: short, imperative, under ~60 characters. Always give one.
- `--repo <path>`: defaults to the repo you're in. From inside a worktree it uses the main
  checkout, which outlives the worktree.
- `--agents claude,codex`: which agents may do it, or "all" (default `claude`).
- `--model claude=sonnet --effort claude=medium`: prefill the allocation. Only when the user
  named a model or effort; otherwise the user sizes it or asks the queue to estimate.
- `--priority N`: 1 is highest, default 3.
- `--pr off|review|merge`: `review` has the agent open a PR and address review comments;
  `merge` also merges it on a 👍.
- `--permissions default|plan|edit`, `--base remote|local|<branch>`, `--auto`.
- `--allocate`: have the queue save the allocation (agent, model, effort, Auto, PR mode) without
  a click. Needs `--model` and `--effort` for one of the agents, and works only when the user
  turned on "Let agents allocate jobs" in Usage Queue's Settings; `add` says whether it's on.
- `--after <id>`: wait until that job is finished (PR merged, or its agent done).
- `--dry-run`: check and print the file without writing it.

## How to queue well

1. **Write a self-contained prompt.** The job runs later, in a new agent with none of this
   conversation. Include the goal, the files or areas involved, what done looks like, how to
   check it (tests to run), and any decisions already made. Paths are relative to the repo root.
2. **Mind the starting point.** By default the job starts from the remote's default branch as
   it is at launch. Unpushed or uncommitted work here isn't there. If the job needs it, say so
   to the user (push first, or use `--base local`).
3. **Chains:** for work that must happen in order, add the first job, take the id it prints, and
   pass it as `--after` to the next. Each job then starts from the remote's latest once the
   previous one's PR is merged, so use `--pr review` (or `merge`) on all but possibly the last.
4. **Don't decide for the user** on `--auto`, `--allocate`, `--pr merge`, `--permissions edit`
   or a model and effort unless they asked. These spend allowance or merge code without a click.
   Use `--allocate` only when the user explicitly asked for the job to be allocated (not just
   queued), and always with `--model` and `--effort`.
5. **Run with `--dry-run` first** when the job is non-trivial, then add it for real.
6. **Report back** with the id(s), the title(s), any `--after` chain, and that the jobs need
   allocating in Usage Queue (the sidebar block in Herdr) before they run. With `--allocate`,
   say whether it was allocated (Auto or Saved) or needs "Let agents allocate jobs" turned on in
   Settings (`add`'s output, or `allocated` in its `--json`, tells you).

## Checking on jobs

`status` with no id is the short summary: a first line of counts by phase ("2 working · 1 needs
you · 3 done today", or "Nothing queued or running"), then allowance, one line per agent as
Herdr's sidebar lights judge it ("Claude: green (Ready) · 62% left of 5h session, resets in 2h ·
brake at 25%"; green: allowance would go unused, so worth running; yellow: room above the
reserve; red: at or below the reserve, below the configured minimum launch headroom, or the reading is stale or missing; running jobs brake at the reserve), "Auto launches are
paused" when they are, then one line per unfinished job (most urgent first, with what to do and
the PR url when it needs the user), and up to 3 jobs done in the last 24 hours. Allowance comes
from Usage Monitor's cached reading; when that's missing or old it says "Allowance: unknown (…)",
and Herdr's sidebar may know better. Its `--json` is `{ counts, active, doneRecently, hiddenDone,
paused, allowance, allowanceError? }`; needs-you rows in `active` carry `next` and `prUrl`;
`allowance` is `[{ agent, light, left, window, resetsAt, reserve, … }]`, or null with
`allowanceError` saying why.

`list` shows each job's phase: `needs-allocation`, `saved`, `auto`, `waiting` (on another
job), `working`, `braked` (paused at the allowance reserve; it resumes by itself), `pr`,
`needs-you`, `done`, its most relevant time ("merged 2h ago", "working for 14m", "queued
3h ago"; in `--json`, `at` in ms and `atKind`: `finished`, `launched` or `queued`), and, once
allocated, its agent, model and effort (thinking level; in `--json`, `agent`, `model` and
`effort`, or `null` before allocation). Unfinished jobs come first by priority, then finished
ones, newest first; jobs finished more than 2 days ago are left out (its last line says how
many) unless `--all`. `status <id>` adds the branch, worktree folder, PR number and recent
events, with times. Allowance is in the `status` summary only.

## Don't

- Don't touch the queue's `state.json` or `history/`: only the queue writes them.
- Don't edit a job that's been allocated: changing its file resets the allocation. Tell the user
  instead; they can **Edit prompt** in the job's dialog.
- Don't use `repeat`, `deadline` or `maxMinutes`: they aren't built yet, and `validate` warns
  about them.
