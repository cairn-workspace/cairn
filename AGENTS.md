# Cairn

One always-on control plane (`apps/server`, SQLite + Drizzle) coordinates work; outbound-only runners (`apps/daemon`, using `packages/oar-runtime/`) execute close to repos and devices; the native client (`apps/nsh`) renders via bootstrap snapshot and realtime invalidation.

## Before every task

Run `git fetch origin main` and read `AGENTS.md` and any linked docs from `origin/main` (never from a stale local `HEAD` or cached prompt). Subagent and delegation briefs for stateful, async, or lifecycle changes (including `apps/nsh` client state machines) must explicitly cite Layer 1 (`docs/ops/verification-3-layer.md` / `docs/tla/`).

## Where to read before editing

| Touching | Read or run first |
|---|---|
| `apps/server/` | `apps/server/AGENTS.md` |
| `apps/daemon/` or `packages/oar-runtime/` | `apps/daemon/AGENTS.md` (`packages/oar-runtime/` is the OAR adapter seam: `scripts/gates/oar-boundary-gate.mjs`) |
| `apps/nsh/` | `apps/nsh/AGENTS.md`; page map: `node scripts/testing/nsh-feature-map.mjs list` |
| Model prompt text | `docs/ops/prompts.md` (how to write, measure and grow it). It lives only in `packages/shared/src/prompts/` and `apps/server/src/prompts/`; a PR touching them needs the owner's `approved` label (`scripts/gates/prompt-approval-gate.mjs`) |
| `infra/systemd/` | `infra/systemd/AGENTS.md` |
| Landing on `main` or production checks | `docs/ops/landing.md`, `docs/ops/production-checks.md` (`cairn/task-*`: `node scripts/ops/landing/ship-cairn-task.mjs`) |
| Verifying changes (TLA+, red-first gates, CLI-only backend, native `apps/nsh`) | `docs/ops/verification-3-layer.md` |
| `scripts/ops/landing/{land,github-ci-evidence}.mjs` or `.github/workflows/ci.yml` | Pass `node --test scripts/ops/landing/merge-queue-invariants.test.mjs` |
| The composer of `apps/nsh` (main box, selected text, annotations) | One component, look fixed by the owner: `scripts/gates/nsh-composer-lock.test.mjs`; a PR touching its files needs the owner's `approved` label (`scripts/gates/prompt-approval-gate.mjs`) |
| Running evals, diagnosing eval failures, or touching `eval/` | `docs/ops/eval-playbook.md` (anti-overfitting and CLI-only rules enforced by `scripts/gates/eval-overfit-gate.mjs` and `scripts/gates/eval-cli-only-gate.mjs`) |
| `infra/`, `docs/` | `docs/deploy/self-hosted-vps.md`, `docs/README.md` |

## Invariants

- **Single path**: retire replaced code in the same change. Put user-visible state in the server API and machine capabilities behind the runner interface.
- **Issues**: track every non-trivial task, bug, or follow-up as a GitHub issue before implementing, and reference the issue number in commits and PRs.
- **Split before starting**: when an issue needs more than one PR, list the PRs in that issue as a checklist first, serialize overlapping files/routes via `dependsOn` while running disjoint PRs in parallel, and land them in order (`docs/ops/landing.md`, "Splitting a large issue").
- **Git and landing**: work in an isolated worktree, stage explicit paths, commit as `xiechimon <157263579+xiechimon@users.noreply.github.com>`, skip postinstall unless authorized, keep history non-destructive (`git worktree remove --force <path>`), and leave other lanes' processes alone. Land via `node scripts/ops/landing/land.mjs` (merge queue; direct pushes to `main` are refused).
- **Claim manual work**: open a Draft PR referencing `Refs #<issue>` up front so automated workers skip it.
- **Shared controls**: ask the owner before an action whose effect reaches past your own task, because it steers other agents or decides what may merge. Labels, rulesets and queue settings are examples, not the list. Your task's own branch, PR and landing need no question.
- **Public text**: issues, pull requests, comments and commits are public. Before you write one, leave out what only our own machines can open: private network addresses, preview links, home directory paths. Name a file by its repository path and a computer by its role ("the shared Mac"), and put screenshots and recordings in `cairn-evidence`. A preview link for the owner goes in the chat reply. `scripts/gates/public-content-gate.mjs` checks titles, descriptions and commits.
- **Failed pull requests**: when a check fails or the queue drops your pull request, read the failing log and find where the mistake started before you change or rerun anything. In the same pull request, fix it there and add the guard that would have stopped it earliest: code that cannot make the mistake, then a check that runs on the pull request, then a rule in this file. Say the cause and the guard in the description. A failure that passes on a rerun is a flaky test: open an issue with the test's name and the log.
- **Prompt language**: text we write for a model is English; the model answers in the user's language. `apps/server/test/prompts-hold-no-repo-leftovers.test.ts` keeps the remaining Chinese lines from growing.
- **Secrets**: keep secrets on the server or in the approved secret channel.
- **Checks and hygiene**: 3-tier verification: (1) `docs/tla/` TLA+ models, (2) invariant contracts + `apps/nsh/feature-map` (`scripts/gates/nsh-feature-map.test.mjs`), (3) live golden journeys. Caps: advisory large-file reminder at 1200 lines (`scripts/gates/file-lines-ratchet.mjs`), 500 KB blobs (`scripts/gates/large-blob-gate.mjs`; media in `cairn-evidence`), dead exports (`scripts/ops/quality/hygiene-ratchet.mjs`). Run one focused test locally (`CAIRN_LOCAL_HEAVY=1` for full suites) and `pnpm exec biome check <paths>`. Regression tests must fail on parent (`node scripts/testing/red-on-parent.mjs -- <test cmd>`). Keep boundaries aligned with `scripts/gates/oar-boundary-gate.mjs`.
- **Repro governance loop**: centralize client storage keys in `apps/nsh/src/lib/storage-keys.ts` (`scripts/gates/nsh-storage-keys-gate.test.mjs`); use `apps/nsh/test/journey-fixtures.ts` for fresh/signed-in/upgrade journeys; verify release notes via `scripts/ops/release/verify-release-notes-smoke.mjs`; capture real macOS `nsh test --target macos` screenshots in isolated detached worktrees (never touching user `~/.cairn` dirs, prod/dev bundle IDs, or ports 8785/8790).
- **Edge cases**: feature PRs mark the 6-category checklist (`PASS` / `N/A`) in `.agents/skills/verify-cairn/SKILL.md`.
- **Judgment and replies**: judge design from any Cairn user's seat; ask the owner when real model access is missing; reply to the owner in Chinese with clear before/after scenarios.
