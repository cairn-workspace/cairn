# Cairn

One always-on control plane (`apps/server`, SQLite + Drizzle) coordinates work; outbound-only runners (`apps/daemon`, using `packages/oar-runtime/`) execute close to repos and devices; `apps/web`, `apps/tauri`, and `apps/nsh` render via bootstrap snapshot and realtime invalidation.

## Where to read before editing

| Touching | Read or run first |
|---|---|
| `apps/server/` | `apps/server/AGENTS.md` |
| `apps/daemon/` or `packages/oar-runtime/` | `apps/daemon/AGENTS.md` (`packages/oar-runtime/` is the single OAR adapter seam, enforced by `scripts/gates/oar-boundary-gate.mjs`) |
| `apps/web/` | `apps/web/AGENTS.md`, `apps/web/DESIGN.md`, `node scripts/gates/design-rules-for.mjs <paths>` |
| `apps/nsh/` | `apps/nsh/AGENTS.md`; every page and how to reach it: `node scripts/testing/nsh-feature-map.mjs list` |
| `infra/systemd/` | `infra/systemd/AGENTS.md` |
| Landing on `main` or production checks | `docs/ops/landing.md`, `docs/ops/production-checks.md` (`cairn/task-*` uses `node scripts/ops/landing/ship-cairn-task.mjs`) |
| `scripts/ops/landing/{land,github-ci-evidence}.mjs` or `.github/workflows/ci.yml` | Must pass `node --test scripts/ops/landing/merge-queue-invariants.test.mjs` |
| `eval/`, `infra/`, `docs/` | `eval/README.md`, `docs/deploy/self-hosted-vps.md`, `docs/README.md` |

## Invariants

- **Single path**: retire replaced code in the same change. Put user-visible state in the server API and machine capabilities behind the runner interface.
- **Issues**: track every non-trivial task, bug, or follow-up as a GitHub issue in this repository before implementing (no Roadmap project board required), and reference the issue number in the commit and PR.
- **Git and landing**: work in an isolated worktree, stage explicit paths, commit as `xiechimon <157263579+xiechimon@users.noreply.github.com>`, skip postinstall unless authorized, keep git history non-destructive (`git worktree remove --force <path>` to discard scratch worktrees), and leave other lanes' processes alone. Land via `node scripts/ops/landing/land.mjs` (merge queue; direct pushes to `main` are refused), then verify production read-only with `node scripts/ops/verify/agent-passage.mjs health --target prod --expect-sha <sha> --wait-deploy`.
- **Claim manual work**: when starting manual work on an issue from any thread or tool, open a Draft PR referencing `Refs #<issue>` up front so automated workers skip it.
- **Secrets**: keep secrets on the server or in the approved secret channel.
- **Checks and hygiene**: run one focused test file locally (`CAIRN_LOCAL_HEAVY=1` for full suites) and `pnpm exec biome check <paths>`. Regression tests must fail on parent source (`node scripts/testing/red-on-parent.mjs -- <test cmd>`). New JS/TS/CSS source comments need a `Comment-Exception: <path> <reason>` commit trailer (`scripts/gates/comment-source-gate.mjs`). Keep harness CLI boundaries and consolidated shared constants aligned with `scripts/gates/oar-boundary-gate.mjs` and `scripts/gates/magic-constants-gate.mjs`.
- **Judgment and replies**: judge design from any Cairn user's seat; ask the owner when real model access is missing; reply to the owner in Chinese with clear before/after scenarios.
