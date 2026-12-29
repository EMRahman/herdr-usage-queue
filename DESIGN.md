# Usage Queue: design

Status: milestones 1–4 are implemented in `herdr-app/mods/usage-queue/`. Milestone 4 includes
Auto launch, done detection, PR reviews and cleanup, the [allowance brake](#5-brake), and
[permission profiles](#permission-profiles).

**Usage Queue** is a Herdr app mod that holds a queue of agent jobs. When one of your
subscriptions has allowance that would otherwise reset unused, it proposes a job for it, with a
recommended model and thinking effort. You choose the allocation and click Launch now, or enable
Auto to launch when allowance frees up. It is a
companion to
[Usage Monitor](https://github.com/EMRahman/herdr-usage-monitor): the monitor shows the
allowance, and the queue spends it.

> Queue jobs; they run on whichever subscription has allowance to spare.

## Why

Subscriptions (Claude Pro/Max, ChatGPT Plus/Pro for Codex, Antigravity, …) bill a flat fee and
limit use with rolling windows: usually a 5-hour session window and a weekly window. Allowance
that is left when a window resets is gone. Usage Monitor already flags that ("Untapped": at least
20 points more allowance left than time left), but nothing acts on it.

No existing Herdr scheduler does this. About 25 were reviewed (Nov 2026): DnzzL/herdr-automations,
kimsuhan/herdr-scheduler, mikedclarke/herdr-shepherd, tiagokriok/herdr-triggers and others. They
all fire on a clock or a webhook. Two can run a custom check before a job (Shepherd's `gate`,
kimsuhan's `poll` scripts), so a quota check could be bolted onto them. None of them reads
allowance, and none routes a job across providers.

## Goals

1. Hold a queue of jobs: a prompt, where it runs, and which agents may do it.
2. Start a job only when doing so spends allowance that would otherwise go unused, and never
   eat into a reserve kept for your own interactive work.
3. When several providers could take a job, pick the one whose spare allowance is lost soonest.
4. Make each decision visible: why a job ran now, on this provider, or why it is still waiting.
5. Recommend a model and thinking effort for each job, and launch only what you approved.

## Non-goals

- **Not cron.** A job has no fixed time. An optional `after`/`deadline` limits when it may run,
  but allowance decides the moment. Jobs on a clock belong in a cron mod.
- **Not the Message Batches API.** The API's batch discount applies to pay-per-token API usage.
  Subscription usage in Claude Code, Codex and others does not go through it.
- **Not a monitor.** Usage Queue does not fetch provider usage itself. It reads Usage Monitor's
  readings ([Data contract](#data-contract-with-usage-monitor)).
- **Not a workflow engine.** One job is one prompt in one agent session. No DAGs: a job can
  wait for one other job (`"after"`) to finish, and that's all.

## Key decisions

1. **Separate mod**, reading Usage Monitor through a published shared-state contract.
2. **Spend only projected waste, above a reserve.** Two gates per pool: *may* it spend
   (headroom above the reserve) and *should* it (allowance projected to reset unused).
3. **A pool's waste is its smallest spare across all its windows.** A short window's leftover
   is not lost while a longer window is behind pace.
4. **Even pace (v1), learned pace later.** v1 assumes you would use your whole allowance, so it
   only spends when you are clearly behind. Learning your real pattern is what later makes it
   spend more.
5. **One launch queue** ([Flow](#flow)). Each job appears there as soon as it is added.
   **Needs allocation** marks jobs that still need a launch configuration.
6. **Manual sizing by default.** A big model can recommend size, model and effort on request.
   A good recommendation saves more allowance than the estimate costs. No token predictions.
7. **The reserve is enforced while jobs run, not only at dispatch** ([Brake](#5-brake)).
8. **Interactive agents in Herdr panes, not headless runs.** You can watch, take over, and answer
   a permission prompt.
9. **Jobs are data**: one JSON file per job, worktree by default, never permission-skipping by
   default.
10. **JSON files now, a database later** ([Storage](#storage)): one storage module, versioned
    records, so moving to a database is a one-off import.
11. **App mod only for v1**; the rule and job format stay runtime-independent so a daemon can
    come later.

## Flow

Each job goes through these steps:

1. **Find allowance.** The [dispatch rule](#dispatch-rule) finds which pools are open and worth
   running, and which of the job's agents can draw on them.
2. **Set the allocation.** Open a **Needs allocation** row to choose Small, Medium or Large
   and set the agent, model and effort. **Estimate with a model** offers a recommendation
   on request ([Estimating](#estimating-model-and-effort)). A job an agent queued with
   `"allocate": true` skips this step when you've turned on **Let agents allocate jobs**.
3. **Launch.** **Auto** (the dialog's primary button) or **Launch now** saves the chosen allocation and starts or schedules the
   job. **Save allocation** keeps the choices for later. Each queue row shows whether its
   allowance permits a launch:
   - **Ready** (green): its pool is worth running; this allowance would otherwise reset unused.
   - **Open** (yellow): its pool is above the reserve but nothing is going to waste; launching
     spends allowance you might want later.
   - **Not yet** (red): its pool is closed, with the reason and when that changes ("weekly 4%
     left until 03:00").

   The job stays in the queue until it launches. With **Auto** enabled, it launches when there
   is allowance and any prerequisite job is finished.

Later, a setting makes approval automatic, per job or for the whole queue: the queue then
estimates, proposes and launches without asking.

## Why a companion, not part of Usage Monitor

- **Different risk.** Usage Monitor only reads and is safe to install anywhere. Usage Queue
  starts agents in your repos, unattended. People who want the gauge shouldn't get automation
  bundled with it.
- **A clean boundary already exists.** Usage Monitor's bridge produces a normalised report with
  every window's percentage and reset time.
- **One change to Usage Monitor:** it publishes its readings as a stable shared-state contract.
  Other mods can use that too.

## Background: what the readings look like

From `bridge.js --cached` at 2026-11-26 22:52 UTC (abridged):

| Provider | Window | Left | Resets in | Time left | Spare (left − time left) |
|---|---|---|---|---|---|
| Claude (Pro) | 5h session | 91% | 4.1h | 83% | +8 |
| Claude (Pro) | 7d weekly | **4%** | 4.1h | 2% | +2 |
| Codex (Plus) | 5h session | **0%** | 1.6h | 33% | −33 |
| Codex (Plus) | weekly | 54% | 5.7d | 82% | −28 |
| Antigravity: Gemini group | 5h | 74% | 1.4h | 27% | **+47** |
| Antigravity: Gemini group | weekly | 68% | 6.4d | 92% | −24 |
| Antigravity: Claude/GPT group | weekly | 50% | 6.4d | 92% | −42 |

Claude also holds one full limit reset (expires 2026-12-10) and Codex holds two.

What this example teaches:

- **The 5-hour window alone misleads.** Antigravity's Gemini 5h window is far under pace (+47),
  but its weekly window is behind pace (−24). Spending that 5h leftover now borrows from later in
  the week, so it is not waste. Hence "smallest spare across windows".
- **The binding window decides.** Claude's 5h window has 91% left, but the weekly window has 4%,
  below the weekly reserve. Claude is closed until both reset at 03:00 UTC.
- **Right now nothing should run.** Every pool is either nearly empty or behind pace on some
  window. The queue waits for a pool to fall behind on all its windows: a moment no cron line
  would name.
- **Providers split allowance by model group** (Antigravity). A route must name the group, not
  only the provider.

## Concepts

- **Provider**: a service with usage windows, from Usage Monitor's report: `claude`, `codex`,
  `antigravity`, `cursor`, `copilot`, `grok`, `opencode`, …
- **Pool**: one set of windows that a run draws on. Usually one account of a provider
  (`claude:personal`, `codex`); for Antigravity, a model group (`antigravity/gemini`). Several
  Claude accounts are separate pools.
- **Window**: `{ length, leftPct, resetsAt }`. `timeLeftPct = (resetsAt − now) / length`.
- **Route**: one way to start an agent, drawing on exactly one pool: the CLI, the model, the
  thinking effort, how to pass the prompt, and whatever selects the account. Built from Herdr's `knownAgents()` /
  `programs.json` plus overrides. Antigravity routes find their group from the group's `models`
  list.
- **Job**: what to do and where (see [Jobs](#jobs)). A job names agents (`claude`, meaning any
  Claude pool) or pins a pool (`claude:work`); the queue expands that into routes.
- **Proposal**: a job plus a route, model, effort and size, and the reason for each. It is made
  by the dispatch rule and the estimate, and launches once you approve it.
- **Reserve**: allowance that is never spent by the queue, per window kind (default 5h: 25%,
  weekly: 15%). Your interactive work keeps priority.

## Dispatch rule

Runs on every new reading, and on a 60s tick. The rule is a pure function
(pools + jobs + now → decision + reason), so it can be tested from recorded readings and reused
by a daemon.

### 1. Headroom: may the queue spend here?

```
headroom = min over the pool's windows w of (w.leftPct − reserve[w.kind])
```

A pool is **open** when headroom is positive and at least the configured minimum (5 points by
default); otherwise it is **closed**. The minimum can be 0, 2, 5 or 10 points.

### 2. Waste: should it spend here?

```
spare(w) = w.leftPct − w.timeLeftPct · expectedUse(w)   // projected leftover at reset
waste    = max(0, min over the pool's windows of spare(w))
urgency  = waste / hours until the binding window (the one with the smallest spare) resets
```

A pool is **worth running** when `waste ≥ MARGIN` (20, the same threshold as Usage Monitor's
Untapped light), or when its binding reset is less than `runBefore` (default 60 min) away and
waste covers a job.

`expectedUse` is 1 (even pace) in v1. That is deliberately conservative: it assumes you would
otherwise use your whole allowance. Learning your real pattern from Usage Monitor's history (you
rarely finish a week; weekdays are heavier than weekends) is the main way to let the queue spend
more, and comes after v1.

### 3. Propose a job and a route

- Jobs are taken by priority, then age.
- Among a job's routes whose pool is open and worth running, pick the highest `urgency`. Ties go
  to the order of the job's `agents` list.
- (Not yet built.) A job close to its `deadline` with no pool worth running may be proposed on any
  **open** pool, with the reason recorded as `deadline`. It still never goes below the reserve.
- The rule's output is a proposal and a readiness status (Ready, Open, Not yet). It launches
  only once approved, and then only when you click Launch now or, with auto-launch, when it is
  Ready.

### 4. Limits

- **Slots**: Auto runs one job per coding agent at a time, or, if you choose **One per model**
  (`state.parallel: "model"`), one per agent and model. Per model is the more aggressive
  choice: one subscription's models share a pool, so they spend it together. A launched job
  holds its slot while its agent is starting, working, waiting on a prompt, or braked; not once
  you've taken it over or marked it finished, or its PR is merged. Resumes don't need a slot:
  the braked job still holds its own. **Launch now** isn't limited: it starts the job even while another job holds the slot.
- **Settle time**: after a dispatch, the pool is held for `settle` (default 10 min), because
  readings lag behind use. The hold ends early once that job has finished (PR merged, marked
  finished, or its agent worked and stopped) and the pool has a reading taken after that.
- **Cost estimate**: each finished job records the drop in `leftPct` on its pool. Only runs
  where no other agent on the same provider was working in Herdr count, so your own work does
  not inflate it. The estimate is the median of recent clean runs (default 5 points before any
  history). It decides whether a job fits; it is not what protects the reserve.
- **Pause switch** stops every dispatch; jobs just stay queued.
- **Settings** (the gear in the panel): Pause, slots, whether agents may allocate the jobs
  they queue (`state.agentAllocate`, default off), the 5h and weekly reserves
  (`state.reserve`), minimum launch headroom (`state.minHeadroom`, default 5 points), and the
  timings in `timing.js` (`state.timing`: how often allowance and
  PRs are checked, the settle time, and how long quiet jobs, stopped PRs and cleanups are
  kept at), plus the GitHub logins in `state.trustedReviewers`, saved in `state.json`. The other
  reserves keep their defaults.

### 5. Brake

While a job runs, the queue keeps reading its pool. When the pool reaches its reserve, the queue
**interrupts** the agent: it presses the agent's stop key with `hc interrupt <terminal>`, as Esc
would. It doesn't kill the agent. The agent stays open in its space with its conversation, and
the worktree stays as it is. When the pool has allowance again, the queue tells the same agent
to carry on. The brake reacts to the latest reading, so provider reporting delays can let usage
cross the reserve before the queue sees it.

**What it watches.** Every job the queue launched, by Launch now or Auto, that is still running:
`state.jobs[id].launched` has the pool, the terminal and the folder. An agent that isn't
`working` (idle, done, or blocked on a prompt) isn't spending, so it isn't touched.

**When it brakes.** On each reading (every 60 s), for the job's pool:

- **At the reserve:** headroom (the tightest window's `leftPct` minus its reserve) is 0 or less.
  Launches need the configured minimum headroom (default 5 points); the brake remains at the
  reserve even when the minimum changes.
- **Stale or missing reading:** the queue can't confirm that the reserve is safe. It checks in
  with Usage Monitor while it has scheduled jobs or jobs to watch or resume.
- Not when you said **Let it finish** for that job (below).

The pool's light can be red for your own work as much as the job's. That's the point: the
reserve is for you.

**How it brakes.**

1. Save the brake to `launched.braked` and record a `braked` history event. Run
   `hc interrupt <terminal> --json` and store the result. Notify once with the pool, the reason,
   and the next reset if known.
2. If the first interrupt fails and the agent is still `working` on the next reading, try once
   more. After two failed attempts, notify so you can stop the agent in its pane.

**While braked.**

- The row shows "Braked · resumes in 2h 10m" (the pool's `changesAt`), or "Braked · stale
  reading".
- **It isn't finished.** An interrupted agent goes idle, which today counts as finished for a
  job without a PR (`trackFinish`). That would wrongly let the jobs waiting on it launch. A
  braked job doesn't finish, and the "stopped without opening a PR" warning doesn't fire.
- **No review rounds.** Review rounds wait. `hc send` to a braked agent would start it spending
  again.
- **You can take over.** If the agent starts working without the queue resuming it, you typed to
  it. The brake mark is cleared, the job is marked `takenOver`, and it isn't braked again: you're
  driving it now.

**Resuming.** When the pool's light leaves red, the queue sends "The allowance is back. Carry on
where you left off." to the same agent. It uses `hc send --if idle` for an idle terminal and
the review sender's `done` handling for a completed turn. It clears `braked` and records
`resumed`. Resumes share the Auto launch limits:

- one per pool per settle period (10 min), and a resume counts as a launch for that limit;
- jobs by priority;
- none while **Pause auto** is on.

If the agent is gone, a replacement starts with the saved launch command in the same worktree
and branch. It gets the original job prompt and any PR instructions, with a reminder to check
`git status` and `git log` first. The original job file version must still be present for a
replacement to receive its prompt.

**Let it finish.** A button in the launched job's dialog sets `launched.noBrake`. A braked run
can resume on the next eligible Auto tick even if its pool is red. New launches on that pool
still wait.

**Code.** The decision is a pure function next to `dueToLaunch` in `queue.js`, tested from
recorded readings:

```
brakeSteps(jobs, state, judged, agentStatus, now)
  → [{ job, step: "brake" | "retry" | "resume" | "restart" | "taken-over" | "observed-stop", reason? }]
```

`main.js` runs the steps (`hc interrupt`, `hc send`, `space.new`) on the 60 s readings tick.

**Tests.**

- Braking and resuming:
  - brake at headroom 0 and when the reading is stale;
  - no brake for an idle or blocked agent, or with Let it finish;
  - retry, then give up;
  - resume when the light leaves red, one per pool per settle period, none while paused;
  - restart when the agent is gone;
  - taken over when it works without a resume.
- Jobs waiting on a braked one stay blocked.
- Review rounds wait while their job is braked.

**Not in this step.** `maxMinutes` (a time limit) can use the same interrupt later. Cost
learning comes later too: the drop from launch to brake is a lower bound on that run's cost.

### Held resets (later)

Claude and Codex can hold full limit resets. The queue never redeems them. When the queue is
backed up and a provider holds a reset that will expire, the panel suggests using it, with the
backlog size, and you decide.

## Estimating model and effort

- **On request.** The result stays on the job until you edit the file or estimate again.
  A job that pins `model` and `effort` opens with those values selected.
- **Big models only**, because picking the right model and effort takes judgement about the task
  and the repo. Estimators are a configured list of each provider's top model at high effort
  (e.g. Opus for Claude). Those on a closed pool are listed but can't be picked.
- **It suggests which to use**: the big model whose pool has the most waste, or the most headroom
  if nothing is going to waste. You can pick another.
- It runs as a one-shot headless call, and its cost is recorded like a job's. It recommends; you
  decide.
- **Output per route:** `{ model, effort, size: "s" | "m" | "l", why }`. It reads the job's
  prompt and takes a short look at the repo.
- **The smallest setup that does the job well**, stepping up when the pool's waste covers the
  bigger size: allowance that would reset unused costs nothing extra.
- **No token predictions.** Size maps to cost through what past runs of that size cost on that
  route ([Cost estimate](#4-limits)). The brake covers a bad guess.
- Effort maps to each agent's own setting (Claude Code's effort level, Codex's reasoning
  effort).

## Jobs

One JSON file per job in `~/.config/herdr-app/usage-queue/jobs/` ([Storage](#storage)). Data only, no code: the only thing a job
runs is the agent. One file per job is easy for an agent to write, and the mod never has to
rewrite a file you are editing. Job files are definitions only; status and history live in the
mod's own state.

```jsonc
// jobs/flaky-hunt.json
{
  "about": "Find and fix flaky tests in myapp.",
  "prompt": "Run the test suite 5 times, list tests that flip, and fix the top one. Open a PR.",
  "where": { "worktree": { "repo": "~/Code/myapp" } },  // the only target so far (or "repo": "…")
  "agents": ["claude", "codex"],                         // agent ids; default ["claude"]
  "model": { "claude": "sonnet" },                       // optional pin; otherwise estimated
  "effort": { "claude": "medium" },                      // optional pin; otherwise estimated
  "launch": "approve",                                   // default; or "auto" (Auto on Save allocation)
  "permissions": "edit",                                 // profile each route maps to its agent's own flags
  "priority": 2,                                         // 1 = highest; default 3
  "pr": "review",                                        // "off" (default), "review" or "merge"
  "base": "remote",                                      // "remote" (default), "local" or a branch name
  "after": "add-schema-mfz1k2",                          // optional: the id (file name) of a job to wait for
  "allocate": true                                       // optional: save the pinned allocation without a click
}
```

The mod reads only the fields above. **Not yet built**, and ignored if a job file has them:

```jsonc
{
  "where": { "background": { "cwd": "…" } },  // or { "space": … }: worktree is the only target
  "agents": ["claude:work"],                  // a pinned pool: one account per provider for now
  "repeat": "weekly",                         // re-queue after it runs
  "deadline": "2026-12-05",                   // propose on any open pool as it nears
  "maxMinutes": 45                            // stop and mark timed out
}
```

An `after` that names no job file holds the job, with "isn't in the queue" on its row, so a
typo doesn't launch it early. A job deleted from the queue doesn't hold anything up: the queue
remembers deleted ids (the last 500) in `state.json` to tell the two apart.

A job leaves the queue once it launches. When `repeat` is built, a repeating job will be
re-queued no earlier than its `repeat` period after its last run, still waiting for allowance
and keeping its saved allocation.
`"launch": "auto"` in the file enables Auto on **Save allocation**. The estimate and
allocation live in state.
`"allocate": true` (the CLI's `add --allocate`) asks the queue to save the allocation itself:
when `state.agentAllocate` is on, the file pins a model and effort for one of its agents, and
the job has no allocation, the queue saves that route with Auto from `launch`, the PR mode and
`after`, records an `approved` event with `by: "agent"`, and notifies you. It does this only the
first time it sees the job, so a job you unallocate stays unallocated. With the setting off the
field is ignored and the job shows **Needs allocation** with the route prefilled.

### Permission profiles

The Add job form saves the profile as `permissions` in the job file. It applies to both
Launch now and Auto and stays with replacements started for a brake or review round.

| Profile | Claude Code | Codex | Antigravity |
|---|---|---|---|
| `default` (or omitted) | Agent settings | Agent settings | Agent settings |
| `plan` | `--permission-mode plan` | `--sandbox read-only --ask-for-approval never` | `--mode plan` |
| `edit` | `--permission-mode acceptEdits` | `--sandbox workspace-write --ask-for-approval on-request` | `--mode accept-edits` |

An agent's `permissions` catalog field can supply argv arrays for `plan` and `edit`. An
explicit profile requires a mapping for the selected agent.

## Running a job

- **Interactive, in a pane.** Agents run as their normal TUI in a Herdr pane, not headless
  (`claude -p`, `codex exec`). You can peek, take over, or answer a permission prompt, and Herdr
  already tracks agent state. The cost: "done" comes from agent state, not an exit code.
- **Start**: through Herdr app commands and `hc`, as the existing app schedulers do:
  - worktree (default): Herdr's `worktree` mod `{branch, argv}` under
    `<worktrees.directory>/<repo>/`, branch `queue/<job>-<timestamp>`;
  - background (not yet built): `hc run --keep --cwd <dir> --label herdr-usage-queue.job=<id> -- <argv>`, no tab;
  - space (not yet built): `space.new {folder, argv, focus: false}`.
  Nothing takes focus.
- **Prompt delivery**: as an argv argument where the agent supports it (`claude "<prompt>"`,
  `codex "<prompt>"`), otherwise typed in once the agent reports `idle`.
- **Done**: the agent reported `done`/`idle` after its first `working`, and nothing has worked
  for 30s. **Blocked**: the agent reports `blocked` (a permission prompt); the job stays
  `blocked`, a toast says so, and its pool slot stays taken until you answer (or, once it's
  built, `maxMinutes` passes).
- **History**: append-only JSONL per day:
  `queued → dispatched(pool, reason, readings) → running → done | failed | blocked | stopped | timedout`.

### PR approval and feedback

Only accounts listed under **Trusted reviewers** can approve with a 👍 reaction, an `APPROVED`
review, or a PR comment saying “Didn't find any major issues.” Your own 👍 also counts. In
`review` mode the queue reports approval for you to merge. In `merge` mode it merges on approval.
The queue sends inline comments, change requests, and PR comments to the agent only from listed
accounts. It excludes your own comments, inline replies, and Codex summaries and receipts.

The default list is `chatgpt-codex-connector[bot]`. Settings accepts comma-separated GitHub
logins and saves the list via `updateState`. Matching ignores case and includes the `[bot]` suffix.
An empty list accepts only your own 👍 and sends no review feedback.

## Storage

JSON files for v1, built so they can move to a database (likely SQLite) later.

| Data | Where | Written by |
|---|---|---|
| Job definitions | `jobs/<id>.json` | You, the form, or an agent |
| Current state per job: estimate, proposal, approval, auto-launch, status, timestamps | `state.json` | Only the mod |
| Events: estimated, approved, launched, finished, cost | `history/<date>.jsonl`, append-only | Only the mod |
| Per-job problem detail: full stderr, argv, git state (redacted) | `logs/<id>.log`, append-only; deleted 7 days after the job finishes | Only the mod |
| Agent and model overrides (optional) | `catalog.json` | You |
| The models and efforts each agent last said it offers | `models.json` | Only the mod |

All in `~/.config/herdr-app/usage-queue/`: outside `mods/`, because Herdr reloads a mod whenever
a file in its folder changes, and inside the app home, where mods may write files.

- **One writer.** Only the mod writes state and history. `state.json` is written to a temp file
  and renamed, so a crash can't leave it half-written.
- **Allocation applies to one version of a job.** The allocation stores a hash of the job file.
  If the file changes, the queue shows **Needs allocation** and Auto requires a new allocation.
- **Ready to move to a database.** All reads and writes go through one small storage module, so
  swapping files for a database changes only that module. Every record carries a `version` and
  a stable job id, and every event has a timestamp. Moving to a database is then a one-off
  import of `jobs/`, `state.json` and `history/`.
- **When to move:** when the daemon arrives (two writers), or when the history gets too big to
  scan.

## Problems and stopped jobs

Each 30 s tick, every launched job that should be working (working, braked or in PR review) is
checked: its worktree folder must exist, and its agent must be running unless it already worked
or has a PR. If not, the job is **stopped**: `launched.stopped` is set, a `stopped` event
(`reason`, `exitCode?`, `lastSeen`) and a fatal `error` are recorded, it frees its slot, and it
shows as needs-you. Polling and braking skip it.

Other problems are **warnings** (the job continues: `gh` can't run, a PR poll fails, allowance
can't be read) or **errors** (a step failed for good: launch failed, cleanup gave up). Events in
the same history files, same `version` 1, with `code`, `message`, `where`, `cwd`, `cwdExists`,
`stderr` (last lines), `count`; errors add `fatal: true`; `recovered` has `code` and `after`.
Readers must ignore event types they don't know.

A problem is logged once. Its unresolved state lives in `state.json` (`jobs.<id>.problems.<code>`:
`since`, `lastAt`, `count`); repeats only bump `count`, and `recovered` is written when the
condition clears. `logs/<id>.log` gets a timestamped block (message, cwd, argv, exit/signal,
git status, full stderr) when a problem first appears or its message changes. Tokens, bearer
headers, URL credentials, `name=secret` pairs and secret-named environment values are redacted
before anything is written (`problems.js`). `gh` failures carry the real cause: missing working
folder, exit code, or signal.

## Data contract with Usage Monitor

Built (milestone 3): Usage Monitor's `contract.js` publishes, after every reading, and the
queue's `readPools` reads it:

```ts
shared("usage-monitor.windows") = {
  version: 1,
  readAt: number,                  // ms epoch of the newest reading
  checkedAt: number,               // ms epoch of Usage Monitor's last read, changed or not
  pools: Array<{
    id: string,                    // "claude", "codex", "antigravity/gemini-models", "cursor"
    provider: string,              // "claude" | "codex" | "antigravity" | …
    account: string | null,
    plan: string | null,
    readAt: number | null,         // this pool's reading; stale when old or null (unknown)
    ttlMs: number | null,          // Usage Monitor's refresh interval for it; stale past 2× + 5 min
    name?: string,                 // the model group, for model-group pools
    models?: string[],             // for model-group pools
    windows: Array<{
      kind: "5h" | "weekly" | "daily" | "monthly" | "other",
      label: string,
      leftPct: number,             // 0–100
      resetsAt: string | null,     // ISO
      lengthMs: number | null,
      light: "untapped" | "on-pace" | "tight" | null,   // display only
    }>,
    heldResets?: Array<{ id: string, label: string, count: number, expiresAt: string | null, usableNow: boolean }>,
  }>,
}
```

- **Raw numbers, not verdicts.** The queue computes its own rule from `leftPct`, `resetsAt` and
  `lengthMs`. `light` is there for display; the queue does not depend on Usage Monitor's pacing
  logic.
- `account` holds the email as Usage Monitor shows it. Usage Queue only shows it locally.
- **Stale readings**: a stale pool is treated as closed, and a running job on it is braked.
- **Pool ids** are the provider for single-account providers. Several accounts of one provider
  (`claude:work`) come later, when Usage Monitor reads them.
- **Freshness**: Usage Monitor polls only while its readout is visible, or while a consumer has
  checked in within 3 minutes: `shared("usage-monitor.consumers") = { [mod id]: ms epoch }`.
  The queue checks in every minute while it has Auto jobs or jobs to watch or resume. Usage
  Monitor's poll still asks providers only on the bridge's adaptive schedule, so the queue never
  calls the provider APIs itself.
- **Fallback** when nothing has been published for 5 minutes (`checkedAt`): an older Usage
  Monitor, or none of its views open. The queue runs `bun bridge.js` for those jobs, or uses
  `--cached` when it only needs to display the lights.

## UI

**Usage Queue** (the panel header) is a single sidebar list. Jobs appear by priority, with dependent jobs grouped
under **Waiting for another job**. A row shows **Needs allocation** or launch controls for its
saved allocation. The job dialog shows manual size choices and an optional estimate.
**Launched** appears below the queue with recent launches and PR statuses. The **dependency
map** (an icon in the header) opens a dialog that draws every job, each beside the job it waits
for: finished jobs at the bottom, then working, then waiting, latest on top. Dragging a waiting
job onto another job makes it wait for that one (onto a job that waits for it, the two swap
places in the chain); dropping it on the dashed **Remove dependency** box that appears at the top of the map while dragging
makes it wait for nothing.

- **A traffic light per coding agent** (Claude, Codex, Antigravity, …):
  - **Green (Ready)**: allowance would reset unused.
  - **Yellow (Open)**: above the reserve, but nothing is going to waste. Launching spends
    allowance you might want later.
  - **Red (Not yet)**: at or below the reserve, below the minimum launch headroom, or the
    reading is stale or missing.

  An agent with several pools (two Claude accounts, Antigravity's model groups) shows its best
  light and expands into one light per pool. Hovering shows headroom, waste and next reset.
- **Add job**: a form (prompt, title, repo, agents, permissions, priority, PR, wait for). Not yet
  built: deadline and repeat in the form, and a prompt that has an agent write a job file with you.
- **Pause** switch.

A possible status-bar item is `1 needs allocation · 2 ready · 1 running`.

## Safety

- Every unattended run is a new agent with the permissions its job's profile gives it. Worktree
  is the default. Starting with `--dangerously-skip-permissions` (or similar) is never a default.
- The reserve gates launches and triggers the brake for active jobs. **Let it finish** can
  override the running brake for an individual job.
- Provider terms: automated use of a consumer subscription may be limited by a provider's terms.
  Check each provider's terms before turning on unattended runs for it. Usage Queue only starts
  the same CLIs you would start by hand, at your request.

## Desktop app only, or a daemon?

| | App mod only (like kimsuhan/herdr-scheduler) | Mod + login service (like herdr-automations, Shepherd) |
|---|---|---|
| Runs while Herdr is closed | No | Yes |
| Install | Copy a folder | Binary + launchd + mod |
| Readings | Shared state, in process | Must read a file Usage Monitor writes |
| Overnight resets | Only if Herdr is open | Yes |

Version 1: **app mod only**, because Herdr is usually open and the install is simpler. The rule
and the job format must not depend on the mod runtime, so a daemon can be added later.

## Open questions

1. How should `expectedUse` be learned: per weekday from Usage Monitor's history, or a single
   "share of the week you usually use"?
2. Name check: "Usage Queue" / `herdr-usage-queue`. Alternative: "Untapped".

## Milestones

1. **Find allowance** (built): pure `rule.js` with tests from real readings, and a traffic light
   per coding agent. Readings through the bridge fallback.
2. **Allocate and launch** (built): one Launch queue with readiness, manual sizing and optional
   estimates, the add-job form, and manual Launch into a worktree in a
   background space. You watch it; no brake or done detection yet. History JSONL is written.
3. **Contract** (built): Usage Monitor publishes `usage-monitor.windows` (+ consumers
   keepalive), so readings keep coming while its readout is hidden. The bridge stays as the
   fallback.
4. **Auto-launch** (built). The Auto toggle and `"launch": "auto"` support unattended runs
   with done detection, PR review rounds, cleanup after a merge, the [brake](#5-brake), and
   [permission profiles](#permission-profiles).
5. **LLM and coding agent integration.** Create a job and schedule it from given details: a
   model (or coding agent) turns the details into a prompt, and the job is queued with its
   size, route, repeat and deadline. The job's title is generated from its content, so it
   doesn't need to be typed (built in the add dialog: a small model suggests it from the
   prompt, and a typed title overrides it). Agents can queue jobs (built: the usage-queue skill
   drives `cli.js add`, which checks a job as the mod reads it and writes it atomically; `list`
   and `status` report back). Allocation stays with you, unless you turn on **Let agents
   allocate jobs** in Settings: then a job added with `--allocate` (`"allocate": true`, which
   needs a pinned model and effort) is allocated as its file says the first time the queue sees
   it, and still goes through slots, the reserve and settle time like any Auto job. Also: cost learning per size and route,
   and background and space runs.
6. Later: global auto approval, learned `expectedUse`, daemon mode (with the move to a
   database), held-reset suggestions.
