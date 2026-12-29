# Herdr Usage Queue

**Queue coding-agent jobs in the [Herdr desktop app](https://herdr.dev) and run them on whichever subscription has allowance to spare.**

Claude Code · Codex · Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Herdr mod](https://img.shields.io/badge/Herdr-mod-2fbf71)](https://herdr.dev/gallery/?type=mods)
[![Runs on Bun](https://img.shields.io/badge/runs%20on-Bun-f9f1e1)](https://bun.sh)

![Usage Queue with manual and automatic launches and jobs waiting on other jobs, beside its dependency map: waiting jobs stacked above the working and merged jobs they wait for, with dashed arrows for waits still in force and a solid green one for a wait that has cleared.](herdr-app/preview.png)

Subscriptions reset their allowance on a clock, and anything left unused disappears. Usage Queue holds jobs you want done and launches them on demand or automatically when there's room—reading allowance from [Usage Monitor](https://github.com/EMRahman/herdr-usage-monitor).

## Install

Requires [Herdr](https://herdr.dev), [Usage Monitor](https://github.com/EMRahman/herdr-usage-monitor), [Bun](https://bun.sh), and `git` (plus the GitHub CLI `gh` for PR automation).

```sh
bun herdr-app/install.ts                   # add to the active personal layout
bun herdr-app/install.ts --layout my-layout
```

This installs the `usage-queue` sidebar mod and the `/usage-queue` (`/uq`) skill for Claude Code, and for Codex (`$usage-queue` / `$uq`) and Antigravity when set up. Pass `--no-skill` to skip the skills.

## How it works

1. **Add a job** — click **+** in the sidebar, queue from an agent (`/uq`), or use the CLI.
2. **Allocate** — pick size, agent, model, and effort, or click **Estimate with a model** to get a suggestion.
3. **Launch or Auto** — **Launch now** starts immediately; **Auto** waits for allowance and a free slot, and pauses/resumes working jobs if allowance hits your reserve. Each job runs in a fresh git worktree (branched from the remote's default branch) in a background space.
4. **PRs & cleanup** *(optional)* — have the agent open a PR, address feedback from trusted reviewers (up to 3 rounds), and optionally merge on a trusted approval or your own 👍. Once merged, clean worktrees and branches are removed automatically.
5. **Dependencies** *(optional)* — chain jobs with **Wait for** (`--after`) so follow-up work starts after the previous job finishes, and view chains in the dependency map, where dragging a waiting job onto another changes what it waits for, and dragging it onto **Remove dependency** clears it.

## Allowance lights

Shown per agent at the top of the queue and beside each job (hover for numbers):

| Light | Meaning | Launch |
|---|---|---|
| 🟢 Ready | Allowance would reset unused if not spent | Yes |
| 🟡 Open | Above the reserve, nothing going to waste | Yes |
| 🔴 Not yet | At or below the reserve (default 5h: 25%, weekly: 15%) or reading is stale | No |

## Queue from an agent or CLI

Use **`/uq`** (`$uq` in Codex) or **`/usage-queue`** (`$usage-queue` in Codex) from any agent session:

```text
/uq fix the flaky auth test and open a PR
/uq split this plan into PRs and queue them in order
/uq            # short queue and allowance summary
/uq list
```

Jobs added by agents appear as **Needs allocation** until you allocate and launch them (unless you ask the agent to `--allocate` and enable **Let agents allocate jobs** in Settings).

Or call the CLI directly:

```sh
Q="bun ~/.config/herdr-app/mods/usage-queue/cli.js"
$Q add --title "Add the schema" --prompt-file plan.md --pr review
$Q add --title "Migrate readers" --prompt "…" --after <job-id> --pr review
$Q status                   # queue and allowance at a glance (or: status <id>)
$Q list                     # active and recent jobs (--all for older)
$Q validate                 # check job files
```

Run `$Q --help` for all options (`--agents`, `--model`, `--effort`, `--priority`, `--permissions`, `--base`, `--auto`, `--allocate`, `--dry-run`, `--json`).

## Configuration & data

- **Settings** (gear icon in the panel header): pause/resume Auto, concurrency (one per agent or one per model), agent self-allocation, reserve thresholds, polling timings, trusted reviewers, and GitHub API budget.
- **Trusted reviewers** defaults to `chatgpt-codex-connector[bot]`. Enter comma-separated GitHub logins and click **Save**. Only listed accounts can approve with a 👍 reaction, an approving review, or a PR comment saying “Didn't find any major issues.” Your own 👍 also counts. The agent receives inline comments, change requests, and PR comments only from listed accounts, with your own comments excluded. Leave the list empty and save to accept only your own 👍 and send no review feedback.
- **Data folder**: `~/.config/herdr-app/usage-queue/` holds `jobs/*.json`, `state.json`, `history/*.jsonl`, and `logs/<job>.log`.
- **Models** come from the agents themselves, checked hourly: `codex debug models`, `agy models`, and Claude Code's own model cache. Each model shows only the efforts it takes. A saved job whose model is withdrawn shows **Model unavailable** until you choose another. The panel warns when an agent's list has been unreadable for 24 hours (or Claude's cache is a week old), and you're told once about a new model whose size the queue doesn't know.
- **Agent overrides**: change the defaults in [herdr-app/mods/usage-queue/catalog.js](herdr-app/mods/usage-queue/catalog.js) by writing `~/.config/herdr-app/usage-queue/catalog.json` (each entry overrides an agent's fields by `id`). Its `models` set the tiers and are the fallback when an agent can't list its own; add `"list": null` to show only yours. `"tiers": { "<model id>": "big" }` (or `mid`, `small`) sizes a single model; only big ones run estimates:
  ```json
  { "agents": [{ "id": "codex", "list": null, "models": [{ "id": "gpt-6.2-astra", "label": "GPT-6.2 Astra", "tier": "big" }] }] }
  ```

## Develop

```sh
bun test                                     # unit tests
herdr-app check herdr-app/mods/usage-queue   # validate the mod
bun herdr-app/mods/usage-queue/cli.js --help # CLI against your queue
bun herdr-app/preview/render.ts              # redraw herdr-app/preview.png (needs Chrome)
```

For architecture, dispatch rules, and job file details, see [DESIGN.md](DESIGN.md) and [herdr-app/RECIPE.md](herdr-app/RECIPE.md).
