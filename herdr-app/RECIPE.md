# Usage Queue

Queue coding-agent jobs in the sidebar and run them on whichever subscription has allowance to
spare. Choose a size, agent, model and effort, or ask a big model to estimate. Click
**Launch**, or **Auto** to have it launch by itself once there's allowance. Each job runs
in a new git worktree, branched from the repo's latest commit on its remote, in a background
space. Allowance comes from [Usage Monitor](https://github.com/EMRahman/herdr-usage-monitor).

![Usage Queue with manual and automatic launches and jobs waiting on other jobs, beside its dependency map: waiting jobs stacked above the working and merged jobs they wait for, with dashed arrows for waits still in force and a solid green one for a wait that has cleared.](preview.png)

## What you see

- **A sidebar block** below the Spaces / Agents (/ Context) lists, above Saved Prompts when
  there is one. It's a weighted share of the sidebar (`weight: 0.35`, `min: 90`), so it resizes
  like the lists. `chrome` background, 1px `border` line above.
- **Header**, 34px, 16px left padding, 8px right: `Usage Queue` at 11.5px medium in `dim`
  a **Dependency map** button (shown once there's a job), a **Settings** button and an **Add a
  job** button. Each is a 24px square, radius 6, with a 14px icon: the mod's own `map.svg`,
  `settings.svg` and `plus.svg`.
- **Lights**, 16px side padding, 12px apart: one per coding agent that has a reading (Claude,
  Codex, Antigravity): an 8px dot and the agent's 13px logo from Herdr's `icons/` folder (an
  agent without one shows its name at 11.5px in `muted`). Hover: the agent's name, its verdict
  and each of its pools' reasons. Fixed colours, as Usage Monitor's: green `#2fbf71`, yellow
  `#d4a72c`, red `#e5534b`. With no readings, one line instead: "Reading allowance…" or the
  error. When any job is on Auto, a "Pause auto" switch sits at the right of the same line;
  while paused it reads "Paused · resume" in yellow.
- **Rows**, 8px side padding, scrolling: 28px tall, radius 7, 8px gaps, `hover` behind them. A
  7px dot (the job's route's light, else the best of its agents'), the job's title at 12.5px in
  `foreground` (cut with `…`), and on the right:
  - **Needs allocation** in `dim` at 11.5px, or a spinner while estimating.
  - **Saved allocation** shows two buttons, 22px tall, 7px side padding, radius 5, 11.5px medium on `raised`:
    **Auto** and **Launch**. Launch is `dim` and does nothing on red. A job on Auto shows one
    highlighted button instead, `accent` text and border on `selected`: "Auto in 2h 10m" (the
    time to the next reset), "Auto now", "Auto in line" (a running job holds its slot), or
    "Paused".
  - Job files that can't be read show as `dim` rows with a red dot and the error.
  - Below the queue, a "Launched" heading (11px medium `dim`) and the last five launched jobs in
    `muted` with how long ago.
- **The job dialog** (580px, `popover`), opened by clicking a row: the title (15px semibold),
  repo · agents · priority · file, where it starts from ("the remote's latest default branch
  (fetched), taken when it launches"), and the prompt in a scrolling box. Then:
  - **Size** offers Small, Medium and Large, plus **Estimate with a model**.
  - **Estimate with a model** expands the list of big models, each a 30px row with its light,
    name and reason, the suggested one marked "Suggested" in green; red ones at half opacity
    and not clickable. "Estimate with …" runs it; while it runs, a spinner and the seconds.
    **Show prompt** shows what it sends; after a run, **Show reply** (the raw reply and the
    CLI's errors) and **Open log**. A failure shows in red.
  - **Allocation** shows the agent routes (light, agent · model · effort, recommendation,
    reason and allowance), and Model and Effort chips (24px,
    radius 6) for the chosen one.
  - Footer buttons include **Delete job**, **Save allocation**, **Auto** and **Launch**.
    Saved allocations can be cleared, and scheduled jobs show **Cancel Auto**.
- **Settings** (520px, `popover`), from the gear: "Usage Queue settings" (15px semibold), then
  sections of 24px chips, each with a `dim` line on what it does: **Auto launches** (On /
  Paused, the same switch as "Pause auto"), **How many Auto jobs run at once** (One per agent /
  One per model), **Reserve** (5-hour: 10–50%, weekly: 5–35%; saved as `"reserve"` in
  `state.json`, and the lights and brake use it at once; minimum room above reserve: 0, 2, 5 or 10 points, default 5, saved as `"minHeadroom"`), **Timing** (each setting from
  `timing.js`: its label in `muted`, chips of its choices, its explanation in `dim`; saved as
  `"timing"` in `state.json`, used from the next check), **GitHub** (`budget.js`: what's
  watched now, its calls an hour and the share of your limit, the same with every queued PR job
  open, what one open PR costs and how many would use the whole REST limit; yellow from 50%, red
  from 100%; then `gh api rate_limit` as it stands, read when the dialog opens, with **Check
  again**), and **Files** (Open data folder).
- **The dependency map** (`popover`, sized to the map: at most 90% of the window, at least
  600×280, centered). Cards and gaps come in three densities (`MAP_DENSITIES` in `graph.js`):
  roomy (210×48 cards, 12.5/11px text), compact (172×42) and dense (140×36, 11.5/10px). The map
  takes the roomiest at which every job fits the room it has, measured from its scroll area
  once laid out (so it follows the window), else the densest, which shows the most and scrolls
  for the rest. The dialog opens at the size of the map at the density that fits 90% of the
  window. Inside: "Dependency map" (15px semibold), and a
  `canvas` box: a strip at its top with the legend and counts (Working in `working`, Waiting in
  `dim`, Merged / done in green), and the map scrolling below it. Each job is a card (210×48 when roomy), radius 8 (a `working` border while it
  works), with a 3px stripe in its stage's colour, its title, and its status ("PR #12 · round
  1/3", "Waits for …", "Needs allocation", "Auto in 2h", "Merged #12 · 3h ago"). Bands from the
  bottom: Merged / done, Working, Waiting, each named in a 104px gutter with a `border` line
  between them. Within a band a job goes up a row for each job of its own stage it waits for, so
  the jobs furthest from running are on top. A job sits above the job it waits for, in its first
  child's column, so a chain is one vertical line; trees with something working are leftmost,
  then waiting, then finished ones (`graph.js`). Arrows are `PathBuilder` curves from each job down to the one it waits for:
  dashed `dim` while the job waited for is unfinished, solid green once it is. Clicking a card
  opens its job dialog on top. A waiting job's card can be dragged (after 4px of movement; less
  is a click): a copy follows the pointer, the card it left fades, and so do jobs it can't wait
  for (finished ones). Over a job it can wait for, that card takes an
  `accent` border on `selected` and a dashed `accent` arrow previews the new wait; the line under
  the title says what releasing does. Dropped on a job, it waits for that one; on a job that waits for it
  (directly or further down), it moves past that job instead of making a loop: it waits for that
  job, and the job that waited for it directly takes over what it waited for (A waits for B, B
  dropped on A: B waits for A, A for what B waited for), with both new arrows previewed. While
  dragging, a **Remove dependency** box takes the legend's place in the map area's top strip
  (46px, inside its border and above the scrolling map; the legend sits there otherwise, so the
  map doesn't move). The box is 38px, radius 6, full width, dashed `dim` border on `canvas`,
  "✕ Remove dependency" at 12px medium and "drop here: … waits for nothing" in `dim`; `accent`
  border on `selected` with the pointer over it; half opacity when the job waits for nothing.
  Dropped there, it waits for nothing. It's beside the waiting jobs at the top and in view
  however far the map is scrolled. Dropped on empty space, outside the map, or where it already
  was, nothing changes. The wait is saved in
  the job's allocation when it has one, else as `"after"` in its job file (`mapDrop` in
  `graph.js` decides; refusals show in yellow under the title).
- **The add dialog** (560px): Title, Prompt (150px), Repository: up to six repo chips
  (24px, radius 6, the folder name; hover for the path), the focused pane's repo first and
  selected, then repos open in local spaces or panes, then recent jobs' repos. Worktrees and
  subfolders count as their repo's main checkout, and folders outside a git repo are left out.
  **Choose…** picks any folder, and the chosen path shows below at 11.5px. Then agent chips (not-installed ones marked), Priority chips (1 high, 2 normal,
  3 low), **Clear** when anything is typed, **Close** and **Add to queue** (⌘↵).

## How it behaves

- **Readings**: every 60s the sidebar copy reads Usage Monitor's published readings,
  `shared("usage-monitor.windows")`, and judges each pool (a provider account, or an
  Antigravity model group). When nothing has been published for 5 minutes (an older Usage
  Monitor, or none of its views open) it runs Usage Monitor's `bridge.js --cached` (Bun)
  instead.
  - **Red (Not yet)**: any window at or below its reserve (5h: 25%, weekly: 15%, daily: 15%,
    monthly: 10%), less than the configured minimum headroom above it (default 5 points), or a reading older than twice the provider's
    refresh interval plus 5 minutes.
  - **Green (Ready)**: the smallest "spare" across windows that run on a clock (% left minus
    % of time left) is 20 or more, or the binding reset is under an hour away and 5 or more
    would be lost.
  - **Yellow (Open)**: sufficient room above the reserve, without projected waste.

  While any job is on Auto it checks in every minute as a consumer
  (`shared("usage-monitor.consumers")["usage-queue"]`), so Usage Monitor keeps reading while
  its readout is hidden, and it takes itself out when no job is on Auto. Without published
  readings it runs the bridge without `--cached` instead. Either way providers are asked only
  on the bridge's own schedule (3 / 15 / 60 min by activity, and just after a reset).
- **Jobs** are `~/.config/herdr-app/usage-queue/jobs/*.json`; a folder watch picks up new and
  edited ones at once. An allocation stores a hash of the file. Editing the file restores the
  **Needs allocation** marker and clears launch eligibility until the allocation is saved again.
- **Estimate**: one-shot, read-only, in the job's repo, with the chosen big model at high
  effort: `claude -p --permission-mode plan --output-format json`, `codex exec --sandbox
  read-only --ephemeral`, or `agy --mode plan --output-format json --print=<prompt>`. The
  prompt carries the job, the repo's file list (`git ls-files`, first 150) and the top 40
  lines of its README, the agents' models and efforts, and the lights, and asks for one JSON
  object. Unknown agents, models and efforts in the answer are dropped. Each run is logged to
  `usage-queue/estimates/<job>-<time>.txt`. The proposal is the estimate's route with the
  greenest, most urgent pool; ties go to the estimator's recommendation.
- **Launch**: `git fetch` the remote, then `git worktree add -b queue/<job>-<time>` under
  Herdr's `worktrees.directory` (default `~/.herdr/worktrees`) at `<remote>/<default branch>`
  (a job's `"base"` can say `"local"` or a branch). No remote, or a failed fetch: the local
  HEAD, with a warning. Then `space.new {folder, argv, task: <prompt>, focus: false}`: the
  agent starts with the prompt as its first message and shows in Spaces, Agents and Context
  like any other. A notification says where it started (`origin/main @ 1a2b3c4`).
- **Auto**: with allowance now (light not red), the same as Launch. Otherwise the job waits;
  each minute the queue launches Auto jobs whose light has left red, by priority, at most one
  per pool, and none on a pool something launched on in the last 10 minutes. Never on red.
  Settings' **How many Auto jobs run at once** (`"parallel"` in `state.json`) limits that:
  **One per agent** (default) or **One per model**. A launched job holds its slot while its agent is
  starting (the first 2 minutes after a launch, resume or restart), working, waiting on a prompt, or
  braked; not once you take it over or mark it finished, or its PR is merged. An Auto job
  behind a held slot shows "Auto in line" (map: "Auto after <job>"). Launch by hand isn't limited.
- **PR and reviews** (`"pr"`, or "When it's done" in the dialogs: No PR / Open a PR / PR +
  merge on 👍): the launch adds instructions to the prompt (commit, push the branch, `gh pr
  create`, don't merge). The sidebar copy then checks every 30s which agent is in the worktree
  and GitHub through `gh`: first `gh pr list --head <branch>`, then the PR's
  reactions, comments, reviews and inline comments. A 👍 (reaction, approving review, or
  "Didn't find any major issues") newer than the last round merges it (squash, else merge, else
  rebase) or, in review mode, notifies you. Otherwise new feedback (inline comments, change
  requests, others' comments; not yours, not Codex's summary) goes to the agent with
  `hc send --if idle` as "Review round N of 3", ending in "@codex review"; a new agent is started
  in the worktree if the old one is gone. New feedback after round 3, a failed merge, or a day
  with nothing happening ends the watch, with a notification. Launched rows show "PR #12 ·
  round 1/3", "Merged #12", "👍 #12" or "Needs you #12".
- **After a merge** (`cleanup.js`): a merged PR, merged by the queue or by you, queues its job's
  leftovers in `state.json`'s `cleanups`, by branch, so deleting the job doesn't keep them. Every
  30s, after the PR checks, each is tried (at most every 2 minutes): `gh pr view --json
  state,headRefOid`, then `git fetch <remote> refs/pull/<n>/head` if that commit isn't local.
  The local branch's tip must be in the PR's head (`merge-base --is-ancestor`: a squash merge
  leaves its commits out of main) and the worktree must have no uncommitted or untracked files
  (`--untracked-files=all`, whatever the repo's `status.showUntrackedFiles`) and no ignored
  files besides rebuildable ones (`node_modules`, `.venv`, `__pycache__`, `dist`, `build`, caches,
  `.DS_Store`, `*.pyc`, `*.log`: `rebuildable()`; a `.env` or a local database keeps it), and
  no edits to files flagged skip-worktree or assume-unchanged (each, up to 50, is hashed and
  compared with the index; status can't see them), or nothing is removed. Then: close the job's own space (one whose folder is the worktree and whose
  terminals are all in it), and on the next pass, once its terminals have stopped and the tip
  is unchanged, `git worktree remove` (no `--force`), `git update-ref -d` with the checked tip
  (not `branch -D`, so a later commit keeps the branch), and `git push <remote> --delete` with
  `--force-with-lease` if GitHub kept the branch and it still points inside the PR. It waits, without asking GitHub, while an
  agent in the worktree is working or blocked, its space is on screen, or a terminal from another
  space is in it. Kept leftovers (unsaved work, later commits, a locked worktree, the PR closed,
  or a week of waiting) notify you once; every outcome is a `cleanup` history event.
- **Wait for** (`"after"`, or "Wait for" in the job dialog): Nothing, or any unfinished
  job that doesn't itself wait on this one. Launch is disabled ("Waiting") and Auto only
  schedules until that job is finished: its PR merged (a PR approved in review mode stays
  watched until you merge it), or, without a PR, its agent worked and then went idle or away.
  The row adds "· after <job>" in `dim`. A deleted job doesn't hold anything up.
- **Draft**: the add form is kept in memory and in `usage-queue/draft.json` (half a second after
  typing stops, and when it closes), so Esc never loses it.
- **History**: every event (added, estimated, approved, scheduled, launched, …) is appended to
  `usage-queue/history/<day>.jsonl`; current state is `usage-queue/state.json`.

## Built from

- **Layout**: `{"id": "usage-queue", "type": "block", "size": {"weight": 0.35}, "min": 90,
  "content": {"mod": "usage-queue"}}`, inserted right after the `sidebar-lists` column (else
  after `agents`, else before `usage-monitor` or `sidebar-footer`). `herdr-app/install.ts` does
  it in the layout on screen, or `--layout <name>`; Herdr's own layouts are refused.
- **`mods/usage-queue/`**: `mod.json` (`place: "none"`); `main.js` (the view: sidebar, job
  dialog and add dialog by `props().dialog`); `rule.js` (pools from Usage Monitor's published
  readings or its bridge report, and their lights); `queue.js` (job files, the lists, choices, what Auto launches); `catalog.js`
  (agents, models, efforts, launch and estimate commands; `usage-queue/catalog.json`
  overrides any agent by id); `estimate.js` (the prompt, parsing the answer); `launch.js`
  (running estimates, the worktree and the launch); `base.js` (which commit to start from);
  `github.js` (the `gh` calls); `graph.js` (the dependency map's layout); `map.svg` (its icon); `review.js` (review rounds); `cleanup.js` (removing a merged
  job's worktree and branches);
  `store.js` (every file read and write); `time.js`.
- **`herdr` functions**: `theme`, `props`, `shared` / `setShared` (a revision that redraws
  every copy; Usage Monitor's readings and consumers), `openOverlay` / `closeOverlay`, `run` (`space.new`, `space.select`,
  `space.close`), `exec`, `readTextFile`, `writeTextFile`, `watchFolder`, `knownAgents`,
  `pickFolder`, `notify`, `focused`, `panes`, `spaces`, `agents`, `terminals`, `appHome`, `home`,
  `checking`; `fs/promises` and `crypto`.
- **Programs it runs**: Bun (Usage Monitor's bridge, which reaches the providers' usage
  endpoints), `git`, the agent CLIs (`claude`, `codex`, `agy`), `gh` (GitHub, for PR jobs:
  reads the PR, merges it), `hc send` (review rounds), and `open` for a log or a PR. It reads
  only its own folder, Herdr's `settings.json`, Usage Monitor's mod folder and the jobs' repos.

## Watch out

- **Data lives outside the mod folder.** Herdr reloads a mod whenever a file in its folder
  changes, so jobs, state and logs are in `~/.config/herdr-app/usage-queue/`.
- **Dialogs lose their work when they close.** Estimates and launches are handed to the sidebar
  copy, which outlives them; a dialog runs them itself only when there's no sidebar copy.
- **A fixed-height block next to another one drags badly**: Herdr resizes the fixed block on a
  line you drag. The queue is weighted and sits outside the lists column so its top line
  moves as dragged.
- **Headless estimators can't ask for permission.** Antigravity answers with nothing when a
  command it tried is denied; that's why the prompt carries the repo's file list and says not
  to run commands. `agy` also needs the prompt attached: `--print=<prompt>`.
- **Setting a text field fires its change handler**: set the other fields before `set_value`.
- Dates are formatted by hand: the runtime ignores `toLocaleString`'s options.
- No brake yet: a launched job isn't stopped if its pool reaches the reserve (drafted in
  DESIGN.md, [Brake](../DESIGN.md#5-brake)). Agents still stop at permission prompts.
- Needs Usage Monitor installed (its published readings, or its bridge and Bun), git, and at
  least one of the agent CLIs.

## Done when

- `herdr-app check herdr-app/mods/usage-queue` passes and `bun test` passes.
- The block shows under the lists with a light per signed-in agent; hovering one shows each
  pool's reason.
- **+** adds a job; Esc keeps the draft and **+** brings it back.
- A new file in `usage-queue/jobs/` shows in Usage Queue with **Needs allocation**.
- **Estimate** with a suggested big model fills the proposal; **Show reply** and **Open log**
  show what came back.
- **Save allocation** reveals launch controls in the same row. Editing the file restores the marker.
- **Launch** makes `queue/<job>-<time>` from `origin/<default branch>` and the agent appears in
  a new space, in Agents, and in Context after its first answer.
- **Auto** on a red job shows "Auto in …" and launches by itself after the reset; on a green
  or yellow one it launches at once.
