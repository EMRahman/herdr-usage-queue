# Herdr Usage Queue

**Queue coding-agent jobs in the [Herdr desktop app](https://herdr.dev) and run them on whichever subscription has allowance to spare.**

Claude Code · Codex · Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Herdr mod](https://img.shields.io/badge/Herdr-mod-2fbf71)](https://herdr.dev/gallery/?type=mods)
[![Runs on Bun](https://img.shields.io/badge/runs%20on-Bun-f9f1e1)](https://bun.sh)

![Usage Queue with manual and automatic launches and jobs waiting on other jobs, beside its dependency map: waiting jobs stacked above the working and merged jobs they wait for, with dashed arrows for waits still in force and a solid green one for a wait that has cleared.](herdr-app/preview.png)

Subscriptions reset their allowance on a clock, and whatever is left when a window resets is
gone. Usage Queue holds jobs you'd like done and launches them on demand or automatically when
there's allowance. You can set each job's size, model and effort by hand or request an estimate. It reads
allowance from [Usage Monitor](https://github.com/EMRahman/herdr-usage-monitor), which must be
installed.

See [DESIGN.md](DESIGN.md) for the design and what's still to come.

## The flow

1. **Add a job** with **+**, or write a JSON file into `~/.config/herdr-app/usage-queue/jobs/`.
   Write the prompt first: the cheapest installed model with allowance (Haiku, say) suggests a
   title from it. Type your own title to override the suggestion, or clear it to get one back.
   Pick the repo from the ones open in Herdr or used by recent jobs (the focused pane's comes
   first), or **Choose…** another folder.
   The job appears in **Usage Queue** with a **Needs allocation** marker.
2. **Set the size** in the job dialog. Choose **Small**, **Medium** or **Large**, and check the
   agent, model and effort. **Estimate with a model** can suggest those settings using
   subscription allowance. **Save allocation** keeps your choices for later. Size records the
   expected work and the allowance light determines when a job can start.
3. **Launch** from the dialog or the queue. **Auto** (the default) launches as soon as there's
   allowance and a free slot (with both now, Auto is the same as **Launch now**). **Launch now**
   starts the job straight away, even if another job is using the same agent. The queue fetches the repo and makes a new worktree
   on a `queue/<job>-<time>` branch from the remote's latest default branch (`origin/main`), then
   starts the agent there in a background space with the prompt as its first message.

   **Settings** (the gear in the panel's header) sets how many Auto jobs run at once:
   **One per agent** (the default) runs one Claude, one Codex and one Antigravity job at a
   time; **One per model** also lets an agent's models run side by side (a Sonnet and an Opus
   job, say). That's more aggressive: Claude's models (and Codex's) all draw on one allowance. The
   next Auto job takes the slot once the running one stops working. **Launch now** isn't
   limited, and Auto launches on one subscription are still spaced 10 minutes apart (a Timing setting).

   If allowance reaches its reserve or the reading goes stale, the queue interrupts a working
   agent and resumes it when allowance returns. The row shows the brake status. **Pause auto**
   also pauses resumes. **Let it finish** in the launched job dialog overrides the brake for
   that run.

4. **PR and reviews** (optional, set per job under "When it's done"): **Open a PR** has the agent
   open a pull request when it's done. The queue then checks it on GitHub every 30 seconds (a Timing setting) and
   sends new review comments back to the agent, up to 3 rounds, each ending in
   `@codex review`. **PR + merge on 👍** also merges it once it gets a 👍 (a 👍 reaction, an
   approving review, or Codex's "Didn't find any major issues"). New comments after the third
   round, or a failed merge, are handed to you with a notification.

   Once the PR is merged (by the queue or by you), the queue tidies up: it closes the job's
   space, removes its worktree, deletes the `queue/…` branch, and deletes the branch on GitHub
   if GitHub didn't. It only does this when everything there is already in the merged PR. A
   worktree with uncommitted or untracked files, ignored files that aren't just build output or
   caches (a `.env`, say), or a branch with commits pushed after the PR, is kept, and you get a notification saying why. It waits while the agent is still working or
   while you have the job's space on screen.

5. **Wait for another job** (optional, under "Wait for" when you add the job or open its dialog).
   The job won't
   launch, by Launch now or Auto, until that job is finished: its PR merged, or, without a PR, its
   agent done. Launches fetch the remote's latest first, so the work goes on top of what was
   just merged. With Auto on, it launches by itself once both the job it waits for is finished
   and there's allowance. The sidebar groups blocked jobs under **Waiting for another job**,
   with "… · after <job>" on each row. A PR the queue stopped working on
   (it needs you, or nothing happened for a day) is still checked every minute for 12 hours
   (both Timing settings), so merging it yourself starts the jobs waiting on it. To let them go without a merge,
   click **Mark finished** in the launched job's dialog, or **Mark <job> finished** in the
   waiting job's.

   The **dependency map** (the icon beside **+**) draws every job as a card, each above the job
   it waits for: **Merged / done** at the bottom, **Working** above, then **Waiting**, with the
   jobs furthest from running at the top. A dashed arrow is a wait still in force; a solid green
   one has cleared. Click a card to open its job.

To change a job's prompt before it launches, click **Edit prompt** under it in the job's dialog,
then **Save prompt**. To rework more than the prompt, click **Edit job details**: the add form
opens filled in with the job's title, prompt, repository, agents, priority, permissions, PR mode
and wait, and **Save changes** writes them back to the same job file (**Back to job** returns
without saving). Both rewrite the job file. Editing a job file, either way or by hand, resets its
allocation and Auto setting. Its queue row shows **Needs allocation**.

## Settings

The gear in the panel's header opens **Settings**, saved in `state.json`:

- **Auto launches**: On or Paused (the same as **Pause auto**).
- **How many Auto jobs run at once**: One per agent, or One per model.
- **Let agents allocate jobs**: Off (the default) or On. On: a job an agent adds with
  `--allocate` is allocated as its file says (agent, model, effort, Auto, PR mode, wait) the
  first time the queue sees it, with a notice and a `by: "agent"` history event. It then shows
  as **Auto** or **Saved**, and you can still change or cancel it before it launches. Off: it
  shows as **Needs allocation**, as any other job.
- **Reserve**: the allowance the queue never spends, for the 5-hour and weekly windows.
- **Timing**, each with its default:

  | Setting | Default | Choices |
  |---|---|---|
  | Check allowance every | 1m | 30s, 1m, 2m, 5m |
  | Space launches on one subscription by | 10m | 5m, 10m, 15m, 30m |
  | Check open PRs every | 30s | 30s, 1m, 2m, 5m |
  | Stop watching a quiet job after | 1d | 12h, 1d, 3d, 1w |
  | Check stopped PRs every | 1m | 1m, 5m, 10m, 30m |
  | Keep checking stopped PRs for | 12h | 12h, 1d, 3d, 1w, 2w |
  | Give up tidying a merged job after | 1w | 1d, 3d, 1w, 2w |

- **GitHub**: what the queue's PR checks cost an hour against your GitHub limits (5,000 REST
  requests and 5,000 GraphQL points an hour for most accounts), for what it's watching now and
  with every queued PR job's PR open too, plus your limits as they stand (`gh api rate_limit`,
  which is free). Each open PR is checked with 4 REST calls and 1 GraphQL query, so at 30s about
  10 open PRs would use the whole REST limit. That limit is shared with everything using your
  `gh` sign-in, the agents included.
- **Files**: opens the data folder.

## The lights

One per coding agent at the top of the queue, and one beside each job:

| Light | Meaning | Launch |
|---|---|---|
| 🟢 Ready | Allowance would reset unused if not spent | Yes |
| 🟡 Open | Above the reserve, but nothing is going to waste | Yes, it spends allowance you might want later |
| 🔴 Not yet | At or below the reserve (by default 5h: 25%, weekly: 15%; change it in Settings) | No |

Hover a light for the numbers.

## Install

```sh
bun herdr-app/install.ts            # into the layout on screen
bun herdr-app/install.ts --layout my-layout
```

It copies `herdr-app/mods/usage-queue/` into `~/.config/herdr-app/mods/` and adds a 230px block
to the sidebar of a personal layout (after Saved Prompts, or after the spaces and agents lists).
It also installs the **usage-queue skill** and its short alias **uq** for Claude Code
(`~/.claude/skills/`), and for Codex (`~/.codex/skills/`) and Antigravity
(`~/.gemini/config/skills/`) when they're set up, so those agents can queue jobs for you
([below](#queue-jobs-from-an-agent-or-the-command-line)). `--no-skill` leaves them out.
To remove it, delete the `usage-queue` block from the layout file and the mod folder (and the
`usage-queue` and `uq` skill folders).

## Queue jobs from an agent or the command line

Type **`/usage-queue`** or **`/uq`** in Claude Code or Antigravity (**`$usage-queue`** or **`$uq`**
in Codex), followed by what to queue, nothing or `status` (a short summary), `list`, or `status <id>`:

```
/uq fix the flaky auth test and open a PR
/uq split this plan into PRs and queue them in order
/uq            # how's the queue? a few lines, phone-sized
/uq list
```

Or just ask: "add this to my usage queue" works too. The agent writes a self-contained prompt and
queues the job with the mod's CLI. `uq` only runs when typed; `usage-queue` also runs when
you ask in your own words. Jobs
appear as **Needs allocation**: the agent queues, you allocate and launch. If you tell the agent to
allocate a job too, it adds `--allocate` (with `--model` and `--effort`), and with **Let agents
allocate jobs** on in Settings the queue saves that allocation without a click.

```sh
Q="bun ~/.config/herdr-app/mods/usage-queue/cli.js"
$Q add --title "Add the schema" --prompt-file plan.md --pr review     # prints the job's id
$Q add --title "Migrate readers" --prompt "…" --after add-the-schema-mx1a2b3c --pr review
$Q status                   # the queue at a glance (also: summary)
$Q list                     # every job and where it is (--all: also jobs done over 2 days ago)
$Q status <id>              # one job: allocation, branch, worktree, PR, recent history, warnings, log path
$Q validate                 # check every job file; exits 1 on errors
```

`add` takes the same choices as the add dialog (`--agents`, `--model claude=opus --effort
claude=high`, `--priority`, `--permissions`, `--pr`, `--base`, `--after`, `--auto`, and `--allocate`), uses the repo
you're in (its main checkout, even from a worktree), and checks the job before writing it: an
unknown agent, model or effort, an `--after` that names no job or makes a loop, or a repo that
isn't there is refused. `validate` also warns about fields the queue ignores. `--dry-run` prints
the file without writing it, and `--json` works on every command. `bun …/cli.js --help` lists it all.

## A job file

```json
{
  "about": "Find and fix flaky tests in myapp",
  "prompt": "Run the test suite 5 times, list tests that flip, and fix the top one.",
  "where": { "worktree": { "repo": "~/Code/myapp" } },
  "agents": ["claude", "codex"],
  "model": { "claude": "sonnet" },
  "effort": { "claude": "medium" },
  "priority": 2,
  "permissions": "edit",
  "launch": "approve"
}
```

`model` and `effort` are optional. Set both to prefill the allocation for an agent.
`"launch": "auto"` enables Auto when you click **Save allocation**.
`"allocate": true` asks the queue to save the pinned allocation itself (and Auto, if
`"launch": "auto"`), the first time it sees the job. It needs `model` and `effort` for one of its
agents and the **Let agents allocate jobs** setting on; otherwise it's ignored.
`"permissions"` selects **Agent default** (`"default"` or omitted), **Plan** (`"plan"`), or
**Edit** (`"edit"`). You can also pick a profile when adding a job in Herdr. The selected agent
uses its own permission flags for Plan and Edit. See [permission profiles](DESIGN.md#permission-profiles)
for the mappings.
`"after"` is the id (file name, without `.json`) of a job to wait for. If no job file has that
id, the job waits and its row says so, so a typo doesn't launch it early; a job you deleted
doesn't hold anything up. `"pr"` is `"off"` (default), `"review"` (open a PR and address reviews) or `"merge"` (and merge
it on a 👍); it needs the GitHub CLI (`gh`) signed in.

`"base"` is the commit the job starts from, taken at launch: `"remote"` (default: fetch, then the
remote's default branch, i.e. the repo's latest on GitHub), `"local"` (your checkout's HEAD,
unpushed work included), or a branch name (that branch on the remote, fetched). Without a remote,
or when the fetch fails, it starts from your local HEAD and the launch notification says so.

## Agents and models

Defaults are in `herdr-app/mods/usage-queue/catalog.js`. To change them, write
`~/.config/herdr-app/usage-queue/catalog.json`; each entry replaces the default agent's fields by id:

```json
{ "agents": [{ "id": "codex", "models": [{ "id": "gpt-6.2-astra", "label": "GPT-6.2 Astra", "tier": "big" }] }] }
```

Only `big` models run estimates. Antigravity models find their allowance group by their label.
For a custom agent, set its `permissions` field to argv arrays for the profiles it supports.
Herdr hands an agent its first message as a plain argument; for one that doesn't take that, set
`prompt` to the argv that carries it, with `{prompt}` where it goes (Antigravity's is
`["--prompt-interactive={prompt}"]`).

## Files

| Path | What |
|---|---|
| `~/.config/herdr-app/usage-queue/jobs/*.json` | Job definitions |
| `~/.config/herdr-app/usage-queue/state.json` | Estimates, approvals, launches (the mod writes it) |
| `~/.config/herdr-app/usage-queue/history/*.jsonl` | Every event, append-only (including `warning`, `error`, `stopped`, `recovered`) |
| `~/.config/herdr-app/usage-queue/logs/<job>.log` | A job's problems in detail (redacted); deleted 7 days after it finishes |

## Develop

```sh
bun test                                       # rule, catalog, estimates, queue, git base
herdr-app check herdr-app/mods/usage-queue     # loads the mod once
bun herdr-app/mods/usage-queue/cli.js --help     # the CLI, against your real queue
bun herdr-app/preview/render.ts                # redraws herdr-app/preview.png (needs Chrome)
```
