---
name: verify-cairn
description: Spin up an isolated scratch live stack (ephemeral ports in ports.json, fresh CAIRN_HOME) to prove live user journeys with Playwright, API, and SQLite evidence; fixture UI specs stay in apps/web e2e.
---

# verify-cairn

Spins up an isolated Hono + Vite dev stack (ephemeral loopback ports in `<worktree>/.claude/verify-run/ports.json`, fresh scratch SQLite DB, auto-logged-in owner), runs Playwright probes without `?scenario=`, and writes evidence under the main checkout `.claude/verify-evidence/`.

- Feature entry points and states live in `features/` recipes and `vp-registry.json`.
- Control Glass journeys: `.cursor/skills/verify-cairn/RUNBOOK.md` and `node .cursor/skills/verify-cairn/scripts/glass.mjs`.
- Released desktop regressions: [post-install-regressions.md](post-install-regressions.md) (checked by `scripts/smoke/post-install.mjs`).

## Stack & worktree discipline

- Never kill existing stacks (`8787` / `5173` / `8399`). `VERIFY_PORT` / `VERIFY_WEB_PORT` pins are refused; scripts validate worktree ownership via `ports.json`.
- Always run scripts from the worktree being tested (`node <worktree>/.claude/skills/verify-cairn/scripts/...` with `VERIFY_REPO_ROOT=<worktree>`).
- Split server/web sources only when the journey requires it: launch from the server/daemon worktree with `VERIFY_WEB_ROOT=<web-worktree>`. The server worktree still owns `ports.json`, SQLite/CAIRN_HOME, daemon processes and cleanup; only the Vite process cwd and web source come from `<web-worktree>`. Example: `VERIFY_WEB_ROOT=/path/to/feat-ui-ux-clean node .claude/skills/verify-cairn/scripts/launch.mjs`; stop it with the normal `cleanup.mjs` in the server worktree.
- **Re-launch after code edits**: Vite ignores `**/.claude/**` (`apps/web/vite.config.ts`), so worktrees under `.claude/worktrees/` must run `cleanup.mjs` then `launch.mjs` after edits.
- Shared live-stack slot (`CAIRN_LIVE_STACK_SLOTS`); idle stacks stop after 5 min (`VERIFY_IDLE_TIMEOUT_MS`), max age 15 min (`VERIFY_MAX_AGE_MS`).
- Read logs with `read_file`, not `tail`.

## Commands

Run `node .claude/skills/verify-cairn/scripts/vp.mjs --help` for full option details.

```sh
node .claude/skills/verify-cairn/scripts/launch.mjs                       # start isolated stack (fresh DB; run in background)
node .claude/skills/verify-cairn/scripts/doctor.mjs                       # read-only health check (/api/user/me, /api/teams, /api/projects, /app)
node .claude/skills/verify-cairn/scripts/vp.mjs list [feature]            # list registered cases and preconditions
node .claude/skills/verify-cairn/scripts/vp.mjs drive <feature> [case]    # run registered case (adds --force / --dry-run / -- <args>)
node .claude/skills/verify-cairn/scripts/vp.mjs capture </app/route> --name <label> [--wait <ms>] [--video]
node .claude/skills/verify-cairn/scripts/cleanup.mjs                      # stop owned stack & residual daemons, keep evidence
```

Core probes (`scripts/drive.mjs`): `new-task`, `api-key` (`fresh-stack`), `search`, `theme`, `board` (`stale`).
Real-daemon + stub-LLM cases pass `--server http://127.0.0.1:<serverPort>` explicitly so `cleanup.mjs` can reclaim residual daemons safely; never kill processes by generic name (`cli.ts start`, `tsx`).
Agent passages (`features/agent-passages.md`) and GitHub emulator (`features/github-emulator.md`) run via `vp.mjs drive`.

## Evidence limits & mechanism artifacts

- Never commit evidence (`main` has no `docs/verify/`). Keep artifacts in `.claude/verify-evidence/`.
- State command, tested commit, surface (`live` vs `fixture`), provider mode (`stub` vs `real`), artifact paths, and limits. Fixture (`?scenario=`) or stub/mock-SSE runs never prove live/real-provider behavior and must never be reported as live LLM verification .
- **Mechanism claims** require compiled or runtime artifacts, never source reads alone:
  - CSS/animation: `pnpm --filter @cairn/web build` -> grep `apps/web/dist/assets/*.css` + runtime `getAnimations()`.
  - Shim/forwarding service: service log file (`/tmp/pi-shim*.log`).
  - Zero consumers: grep current tree including dynamic concatenations.
  - Wire/disk format: run both unit (`apps/daemon/test/`) and integration (`VITEST_PROJECT_SET=integration pnpm test`).
  - Shared schema: `packages/shared/test/snapshot.test.ts`.
  - Field runtime value: live-stack `curl /api/...` JSON + read-only SQLite query.

## UI reference comparison

Rules: `node scripts/design-rules-for.mjs <paths>`; brief/table: `.claude/skills/design-cairn/RUNBOOK.md`.
Capture live/seeded states at 1440 and 390 (light and dark), include ~400ms slow-network and 50ms rapid-repeat checks, montage side-by-side (`magick montage <ref> <ours> -tile 2x1 -geometry 1000x+8+8 <state>-compare.png`), and judge each pair in one sentence.

## Production checks

Production (`tw-dev`) is read-only: confirm deployed SHA via `node scripts/ops/agent-passage.mjs health --target prod --expect-sha <landed-sha>` and read via `node scripts/ops/agent-passage.mjs api --target prod GET <path>` (`docs/ops/production-checks.md`; never read tokens). Walk journeys at the landed SHA on GitHub runners: `gh workflow run verify-journey.yml -f sha=<landed-sha> -f page=<route> [-f script=<journey module>]`.

## Helpers

`scripts/vp.mjs` (CLI entry) | `scripts/launch.mjs` | `scripts/doctor.mjs` | `scripts/drive.mjs` | `scripts/drive-agent-passages.mjs` | `scripts/cleanup.mjs`.
For fixture/visual regression, run targeted specs under `apps/web` e2e instead of this skill.
