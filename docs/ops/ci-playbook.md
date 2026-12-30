# CI Playbook

Rules for adding or changing checks in `.github/workflows/ci.yml` so pull requests stay fast and scoped to what changed.

## Rules

1. **Single-source change routing and critical-path sharding**: `.github/workflows/ci.yml` delegates classification to `scripts/ops/ci/classify-changes.mjs`. On `pull_request`, `vitest-light` scopes single-package changes (`apps/server/`, `apps/daemon/`, `packages/shared/test/`, `packages/oar-runtime/test/`, `infra/workers/`) and computes shard count from `scripts/testing/vitest-light-timings.json` against the `verify-core` critical-path budget (1, 2, 4, or 6 shards). `merge_group` always runs `vitest-scope=all` across all 6 shards.
2. **Enforce routing invariants with static gates**: `scripts/gates/ci-routing-boundary-gate.mjs` runs in `verify-core` and verifies: (a) every `packages/shared/` file transitively imported by `apps/nsh/` triggers `native-client`, (b) every package reverse-dependency closure stays covered by `vitest-scope`, and (c) dynamic shard partitions are complete, disjoint, and non-empty. `docs/tla/` inventory and stray-file checks run in `verify-core` (`scripts/gates/tla-inventory-gate.test.mjs`), keeping `docs/tla/` PRs out of `ops-tests`.
3. **Reuse existing jobs**: place fast static and unit gates inside `verify-core` and script tests inside `ops-tests`. Do not create new workflow jobs unless the step needs a different runner, permissions, or caching strategy.
4. **Keep PR checks fast**: full suites (`vitest-integration`, `pack-smoke`, heavy checks) run only on `merge_group` (`docs/ops/landing.md`). Every check must roll up into the required `check` job so no job can fail silently.
5. **Verify workflow invariants before landing**: whenever `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `scripts/ops/ci/`, or `scripts/ops/landing/` changes, pass:
   - `node --test scripts/ops/ci/classify-changes.test.mjs`
   - `node --test scripts/gates/ci-routing-boundary-gate.test.mjs`
   - `node --test scripts/ops/landing/merge-queue-invariants.test.mjs`
   - `node --test scripts/gates/workflow-concurrency.test.mjs`
   - `node --test scripts/gates/workflow-scalars.test.mjs`
   - `node --test scripts/gates/ci-pr-base.test.mjs`

## Gate Ownership

The canonical path-to-gate mapping across all 8 chains lives in `scripts/gates/chain-verification-matrix.json` and is enforced fail-closed by `scripts/gates/chain-verification-gate.mjs` (`docs/ops/verification-3-layer.md`). Do not duplicate path regexes here; update the matrix first.

| Area | Enforcing gate / doc |
|---|---|
| All 8 chain contracts (core agent, routing, daemon/OAR, state machines, DB, `apps/nsh`, security, CI/ops) | `scripts/gates/chain-verification-matrix.json` + `scripts/gates/chain-verification-gate.mjs` (`docs/ops/verification-3-layer.md`) |
| `ci.yml` change classification and dynamic `vitest-light` sharding | `scripts/ops/ci/classify-changes.mjs`, `scripts/gates/ci-routing-boundary-gate.mjs` |
| `eval/` CLI-only and anti-overfit guards | `scripts/gates/eval-cli-only-gate.mjs`, `scripts/gates/eval-overfit-gate.mjs` (`docs/ops/eval-playbook.md`) |
| Model prompts and protected composer files | `scripts/gates/prompt-approval-gate.mjs` (`docs/ops/prompts.md`) |
| `apps/server/src/` & `apps/daemon/src/` Layer 3 CLI evidence | `scripts/gates/backend-layer3-evidence-gate.mjs` |
| `apps/nsh/` visual & interactive video evidence | `scripts/gates/nsh-visual-evidence-gate.mjs` |
| `packages/oar-runtime/` boundaries | `scripts/gates/oar-boundary-gate.mjs` |
| Cross-OS & Windows daemon compatibility | `cross-os` matrix job in `.github/workflows/ci.yml` (`macos-latest`, `windows-latest`) |

## Workflow Tiers

GitHub Actions workflows follow a three-tier layout with a single required PR/merge-queue check (`check` from `.github/workflows/ci.yml`):

1. **Single PR & merge-queue gate**: `.github/workflows/ci.yml` (path-filtered Linux, macOS, and Windows checks aggregated into `check`; retired overlapping `cross-os-ci.yml` and `windows-test.yml` are folded into `cross-os`).
2. **Dedicated OS packaging & release workflows**: `nsh-build.yml`, `nsh-canary.yml`, `nsh-ios.yml`, `runner-release.yml`.
3. **Security, scheduled & post-merge safety-net workflows**: `codeql.yml` (path-scoped `javascript-typescript`, `rust`, and `actions` on PRs; full 3-language scan on `push: main` and weekly schedule; excludes `ruby`), `daily-eval.yml`, `main-safety-net.yml`, `weekly-clock-skew.yml`.
