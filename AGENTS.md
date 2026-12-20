# Cairn Development Rules

## Repository map (ownership)

| Path | What it is | Read first |
|---|---|---|
| `apps/server/` | Control plane: API, Coordinator, tasks, persistence, channels | `apps/server/AGENTS.md` |
| `apps/daemon/` | Runner: execution, machines, workspaces, computer tools | `apps/daemon/AGENTS.md` |
| `apps/web/` | Shared UI for browser/PWA/desktop | `apps/web/AGENTS.md`, `apps/web/DESIGN.md` |
| `apps/tauri/` | Tauri 2 desktop shell and native integration only | — |
| `packages/shared/` | Cross-package types and utilities (browser-safe root; Node-only under `src/node/`) | — |
| `integration/` | Cross-process integration tests | — |
| `eval/` | Real-model evaluation harnesses, not product runtime | `eval/README.md` |
| `scripts/` | Dev, gate, testing, release, and ops helpers (`gates/`, `testing/`, `release/`, `lib/`, `ops/{landing,deploy,release,security,quality,verify}/`) | `docs/ops/landing.md` |
| `infra/` | Deployment, container, systemd, launchd, app-token mint, and edge worker configs (`compose/`, `docker/`, `systemd/`, `launchd/`, `app-token-mint/`, `workers/`) | `docs/deploy/self-hosted-vps.md` |
| `site/` | Public website | — |
| `docs/` | User, deploy, ops and security documentation | `docs/README.md` |

## System shape

Cairn is a personal agent desktop environment: one always-on control plane coordinates work, and one or more runners execute that work close to the repositories, browsers, files and devices they need.

- Presentation: `apps/web`, `apps/tauri` — rendering, interaction, notifications.
- Control plane: `apps/server` — Coordinator, tasks, schedules, memory, channels, machine registry, stored state, API and realtime fan-out. It is the only coordination point; runners connect outward to it and never coordinate directly with one another.
- Execution plane: `apps/daemon` — workspace preparation, runtime processes, git operations, computer/browser tools, upload of results.
- Shared contracts: `packages/*`, `infra/workers/*`.

Main flow: the owner talks to the Coordinator; the Coordinator answers directly or creates a task; the server dispatches the task to an online runner; the runner prepares an isolated workspace, runs the selected agent runtime, streams progress back and finishes with a result; the server records state and drives review/merge or follow-up work. Production landing uses the explicit preflight, push queue, main guard and production checks; agents do not improvise a separate release path.

Low-frequency relational state lives in SQLite. High-frequency progress is streamed to clients and persisted well enough for resume/reconnect behavior; do not design new features around a second coordination database. Browser clients load a bootstrap snapshot, then keep fresh through realtime invalidation and focused queries.

Rules of thumb:

- Keep one path for one behavior. Retire the replaced implementation in the same change.
- Put user-visible state in the server API, not in runner-local guesses or duplicated client state.
- Put machine-specific capability behind the runner interface; the server should not assume every machine can do everything.

## Rules that apply everywhere

- Never force push, use `--no-verify`, bypass hooks, run `git reset --hard`, `git clean`, `git stash`, or `git checkout .`, kill another lane's processes, or commit verification evidence or secrets. Stage explicit paths only.
- To discard or rewind a scratch worktree, remove it with `git worktree remove --force <path>` and add a fresh worktree at the commit you want.
- Commit as `xiechimon <157263579+xiechimon@users.noreply.github.com>` from an isolated worktree. Skip postinstall scripts unless authorized.
- Ship on `main` through the tested-SHA path in `docs/ops/landing.md`: rebase onto `origin/main`, run `node scripts/ops/landing/preflight.mjs --wait`, land with `node scripts/ops/landing/push-queue.mjs --wait` (it opens a pull request, enables auto-merge and waits for the merge queue to report MERGED; direct pushes to `main` are refused), watch CI, then verify production read-only with `node scripts/ops/verify/agent-passage.mjs health --target prod --expect-sha <merge commit> --wait-deploy` (`docs/ops/production-checks.md`). To check or stop your own preflight run, use `node scripts/ops/landing/preflight.mjs --status` / `--cancel`.
- Ship self-developed Cairn task branches (`cairn/task-*`) onto `main`, only in the task's ship turn (the owner's 合并/交付; the runner refuses base-branch updates in any other turn), through the in-repo gate `node scripts/ops/landing/ship-cairn-task.mjs` (which wraps `scripts/ops/landing/heavy.sh`, records evidence under `${XDG_STATE_HOME:-~/.local/state}/cairn/evidence`, and invokes `scripts/ops/landing/integrate-slice.mjs` -> `preflight.mjs --wait` -> `push-queue.mjs --wait`).
- Edits to `scripts/ops/landing/{push-queue,rebase-equivalence,github-ci-evidence}.mjs` or `.github/workflows/ci.yml` must pass `node --test scripts/ops/landing/merge-queue-invariants.test.mjs`.
- OAR migration work follows `docs/oar-vnext.md`; do not create a parallel orchestration path.

## Judgment

- Judge design from any Cairn user's seat; keep owner preferences out.
- **Reference products, in this order: [Amp](https://ampcode.com/manual), then [Paseo](https://github.com/getpaseo/paseo), then [Orca](https://github.com/stablyai/orca).** Before designing a feature, changing an architecture or fixing a bug whose cause is structural, look at Amp; move to the next only when the one before gives no satisfying answer, and cite the one you followed (file and line, or manual section). Subscriptions and accounts are already decided on Orca's model.
- Read before editing; check all consumers before renaming or deleting; fix the whole bug class across touched paths; regression tests must fail on the parent source. Prove red-on-parent with `node scripts/testing/red-on-parent.mjs -- <test cmd>`.
- Treat code as the explanation: rename, narrow types, extract a function, or encode invariants in tests before writing a comment. Reserve comments for external constraints or non-obvious why that code cannot express; a new JS/TS/CSS source comment is an exception and needs a `Comment-Exception: <path> <reason>` trailer in the commit. `node scripts/gates/comment-source-gate.mjs` enforces this.
- Run one focused test file locally (`CAIRN_LOCAL_HEAVY=1` for full suites) and `pnpm exec biome check <paths>` before committing.
- Keep secrets on the server or in the approved secret channel; never write them into transcripts, docs, fixtures or git.
- PR titles, PR bodies, and commit messages must be English-only (no mixed Chinese-English); use OpenCode free models first for real-model verification, reserving Doubao (`acp:doubao`) for ACP-specific tests.
- UI / frontend PRs (`apps/web/src`, `apps/tauri/src-tauri`) and user-observable backend PRs (routing, quota/usage, SSE, notifications, performance, cross-machine) must attach real runtime before/after screenshot or video evidence in the PR body/comments (or 8977 review index) after visual inspection—never claim acceptance from text or tests alone; high-risk PRs labeled `needs-3-machine-verify` require `[3-machine-verified]` multi-machine verification before merge; internal-only backend changes attach real command/test evidence.
- Ask the owner when real model access is required but missing.
- Reply to the owner in Chinese through concrete before/after scenarios.
