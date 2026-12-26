---
name: verify-cairn
description: Spin up an isolated scratch server stack (free port in ports.json, fresh CAIRN_HOME) to prove server, runner, and native apps/nsh behavior with real API, SQLite, and AppKit screenshot evidence.
---

# verify-cairn

Starts an isolated server (free loopback port in `<worktree>/.claude/verify-run/ports.json`, fresh scratch SQLite DB, auto-logged-in owner) and writes evidence under the main checkout `.claude/verify-evidence/`. UI probes and screenshots target the real native `apps/nsh` client (`vp.mjs drive nsh-native live` against the isolated stack, or `node scripts/testing/nsh-feature-map.mjs list` for catalog walks) — never deprecated `apps/web` or Vite.

- Feature entry points and states live in `features/` recipes and `vp-registry.json`.

## Stack & worktree discipline

- Never kill existing stacks (`8787` or another lane's port). A `VERIFY_PORT` pin is refused; scripts validate worktree ownership via `ports.json`.
- Always run scripts from the worktree being tested (`node <worktree>/.claude/skills/verify-cairn/scripts/...` with `VERIFY_REPO_ROOT=<worktree>`).
- After server or runner edits, run `cleanup.mjs`, then `launch.mjs`.
- Shared live-stack slot (`CAIRN_LIVE_STACK_SLOTS`); idle stacks stop after 5 min (`VERIFY_IDLE_TIMEOUT_MS`), max age 15 min, 60 min with `--real-agent` (`VERIFY_MAX_AGE_MS`).
- `--real-agent` uses one home for server and runner, like the app, and links `~/.cairn-verify/accounts` (`VERIFY_ACCOUNTS_DIR`): accounts added there stay signed in for later runs. Sign-in is done once by the owner; an account change is verified on two accounts from it. Run one such stack at a time.
- Read logs with `read_file`, not `tail`.

## Commands

Run `node .claude/skills/verify-cairn/scripts/vp.mjs --help` for full option details.

```sh
node .claude/skills/verify-cairn/scripts/launch.mjs                       # start isolated stack (fresh DB; run in background)
node .claude/skills/verify-cairn/scripts/launch.mjs --real-agent          # start isolated source-build stack with runner + this computer's host login
node .claude/skills/verify-cairn/scripts/doctor.mjs                       # read-only health check (/api/user/me, /api/teams, /api/projects)
node .claude/skills/verify-cairn/scripts/vp.mjs list [feature]            # list registered cases and preconditions
node .claude/skills/verify-cairn/scripts/vp.mjs drive nsh-native live     # drive native apps/nsh against isolated stack (Light-mode AppKit shots on macOS)
node .claude/skills/verify-cairn/scripts/vp.mjs drive nsh-native agent-walk --force -- --send="..." # send a message in the real window and walk reply, tools, and tasks
node .claude/skills/verify-cairn/scripts/vp.mjs drive <feature> [case]    # run registered case (adds --force / --dry-run / -- <args>)
node .claude/skills/verify-cairn/scripts/cleanup.mjs                      # stop owned stack & residual daemons, keep evidence
```

Native `apps/nsh` live probes run `nsh test --target macos` without `--foreground` (so verification windows never steal focus) using `testID` selectors and default to Light-mode AppKit screenshots.
Real-daemon + stub-LLM cases pass `--server http://127.0.0.1:<serverPort>` explicitly so `cleanup.mjs` can reclaim residual daemons safely; never kill processes by generic name (`cli.ts start`, `tsx`).
Agent passages (`features/agent-passages.md`) and GitHub emulator (`features/github-emulator.md`) run via `vp.mjs drive`.

## Evidence limits & mechanism artifacts

- Never commit evidence (`main` has no `docs/verify/`). Keep artifacts in `.claude/verify-evidence/`.
- Require real native runtime artifacts only: capture real macOS AppKit Light-mode screenshots from `apps/nsh` (never deprecated `apps/web`, and never synthetic HTML or JSON summary cards rendered as fake UI screenshots).
- State command, tested commit, provider mode (`stub` vs `real`), artifact paths, and limits. Stub/mock-SSE runs never prove live/real-provider behavior and must never be reported as live LLM verification.
- **Mechanism claims** require compiled or runtime artifacts, never source reads alone:
  - Zero consumers: grep current tree including dynamic concatenations.
  - Wire/disk format: run both unit (`apps/daemon/test/`) and integration (`VITEST_PROJECT_SET=integration pnpm test`).
  - Shared schema: `packages/shared/test/snapshot.test.ts`.
  - Field runtime value: live-stack `curl /api/...` JSON + read-only SQLite query.

## Feature PR edge-case checklist

Mark each category `PASS` or `N/A` (with brief reason) before landing a feature PR:

- **空态** (Empty state): zero records, blank response, or unconfigured state renders cleanly.
- **超长多语言** (Long / CJK / Unicode): long strings, CJK, emoji, and RTL text avoid truncation/overflow/parse breaks.
- **断网超时** (Offline / timeout): aborted requests, slow backends, and timeouts recover without hanging.
- **权限拒** (Auth / permission denied): 401/403, missing token, or cross-team access fails closed.
- **并发连点** (Concurrency / double-click): duplicate submits and overlapping transitions remain idempotent.
- **脏输入迁移** (Malformed input / migration): invalid payloads and legacy stored state degrade safely.

## Production checks

The hosted server auto-deployment on `tw-dev` is retired (the owner runs Cairn in Docker instead); verify changes on an isolated local stack via `--target local --own-stack` (`docs/ops/production-checks.md`; never read tokens).

## Helpers

`scripts/vp.mjs` (CLI entry) | `scripts/launch.mjs` | `scripts/doctor.mjs` | `scripts/drive-nsh-live.mjs` | `scripts/drive-agent-passages.mjs` | `scripts/cleanup.mjs`.
