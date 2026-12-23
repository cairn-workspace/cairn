---
title: "15. Contributor & Local Engineering Guide"
description: "This guide covers Cairn's end-to-end engineering workflow from local setup through CI ratchets, merge-queue landing, and post-deploy verification."
---

This guide covers Cairn's end-to-end engineering workflow from local setup through CI ratchets, merge-queue landing, and post-deploy verification.

## PR-to-Production Pipeline

```mermaid
flowchart LR
  W["Worktree"] --> T["Red-First"]
  T --> G["Local Gates"]
  G --> Q["land.mjs"]
  Q --> CI["CI + TLA+"]
  CI --> P["Live Check"]
```

## Local Development Commands (`package.json`)

Install dependencies without triggering untrusted postinstall scripts:

```bash
pnpm install --frozen-lockfile --ignore-scripts
```

| Command | Purpose |
|---|---|
| `pnpm dev` | Runs web (`@cairn/web`), server (`apps/server`), and daemon (`apps/daemon`) together via `concurrently` |
| `pnpm dev:web` / `pnpm dev:server` / `pnpm dev:daemon` | Start an individual package during focused debugging |
| `pnpm --filter @cairn/site build` | Run GEO quality gate, compile Astro/Starlight, render `pele` SVGs, and build Pagefind + sitemap |
| `pnpm typecheck` | Run TypeScript typechecking across all workspace packages |
| `pnpm lint` | Run Biome CI formatting and lint checks |
| `pnpm test` | Run the Vitest test suite |
| `pnpm test:changed` | Run only tests affected by the current git diff (`scripts/testing/test-changed.mjs`) |
| `pnpm cairn-eval` | Run offline Coordinator and worker behavior evaluations |
| `pnpm prepush` | Execute pre-push validation checks (`scripts/release/prepush.mjs`) |

## Test Taxonomy

| Layer | Location | What it verifies |
|---|---|---|
| Unit & contract | `packages/shared/test/`, `apps/server/test/`, `apps/daemon/test/` | Pure schema invariants, SSOT registries, state helpers, negative controls |
| Integration | `integration/test/` | Real running servers, docs site routing (`integration/test/site-search.test.ts`), browser checks |
| Native desktop | `apps/nsh/` | Native desktop TSX components, store signals, update rules |
| Offline eval | `eval/` | Deterministic grading of Coordinator orchestration and worker loops |
| Formal verification | `docs/tla/` | TLC model checking for `StepClaim.tla`, `MergeGate.tla`, and 9 runtime lifecycle models |

## CI Gate & Ratchet Catalog (`scripts/gates/`)

Every structural invariant is guarded mechanically in `.github/workflows/ci.yml`:

| Gate script | Invariant enforced |
|---|---|
| `scripts/gates/oar-boundary-gate.mjs` | Only `packages/oar-runtime` imports `@botiverse/oar` directly |
| `scripts/gates/oar-zero-stale-scan.mjs` | Prevents retired OAR identifiers or stale runtime shims from returning |
| `scripts/gates/import-cycle-gate.mjs` | Blocks new circular imports against baseline (`scripts/gates/import-cycle-baseline.json`) |
| `scripts/gates/file-lines-ratchet.mjs` | Prevents hotspot files from growing past line ceilings (`scripts/gates/file-lines-baseline.json`) |
| `scripts/gates/type-escape-ratchet.mjs` | Blocks new unsafe type escapes (`scripts/gates/type-escape-baseline.json`) |
| `scripts/gates/magic-constants-gate.mjs` | Requires shared limits/codes/markers to live in `@cairn/shared` |
| `scripts/gates/comment-source-gate.mjs` | Blocks gratuitous new source comments |
| `scripts/gates/public-content-gate.mjs` | Blocks private quota disclosures, identifiers, and sensitive strings in diffs and commit messages |
| `scripts/gates/docs-path-gate.mjs` | Verifies every backticked repo path, retired URL check, EN/ZH parity, sync, and `pele` Mermaid syntax |
| `scripts/gates/site-config-gate.test.mjs` | Locks `site/`, READMEs, and deploy workflow to `packages/shared/src/data/site-config.json` |
| `scripts/gates/perf-budget-ratchet.mjs` | Prevents loosening client ceilings in `apps/web/perf/budgets.json` |
| `scripts/gates/issue-ref-gate.mjs` | Requires pull requests to reference a tracking issue |
| `scripts/gates/allowlist-commit-gate.mjs` | Guards edits to allowlists so exemptions require explicit review |
| `scripts/gates/lessons-freeze-gate.mjs` | Keeps frozen lesson records immutable |
| `scripts/gates/nsh-surface-gate.test.mjs` | Protects `apps/nsh` public UI/update boundaries |
| `scripts/gates/nsh-feature-map.test.mjs` | Every page, sheet and component of `apps/nsh` is in its feature map |
| `scripts/gates/knip-production-gate.test.mjs` | Detects dead production files |
| `scripts/gates/no-cross-app-test-imports.test.mjs` | Prevents tests from coupling across independent apps |
| `scripts/gates/workflow-concurrency.test.mjs` & `scripts/gates/workflow-scalars.test.mjs` | Ensures GitHub Actions workflows stay safe and properly quoted |

## Landing & Post-Deploy Rules

1. **Isolated worktree**: Never edit the clean main checkout directly; create a feature branch inside a dedicated worktree and remove it after merge.
2. **Merge queue only**: Direct pushes to `main` are blocked. Queue changes via `node scripts/ops/landing/land.mjs` (full procedure in `docs/ops/landing.md`).
3. **Verify live deployment**: After landing, run `node scripts/ops/verify/agent-passage.mjs health --target prod` (details in `docs/ops/production-checks.md`) and verify `site-deploy.yml` for any `site/` changes.
4. **Update living docs in the same PR**: Run `node scripts/docs/sync-site-architecture.mjs` after editing `docs/architecture/` or `docs/adr/`, and always add matching Chinese pages under `site/src/content/docs/zh-cn/`.

## Related Documents

- [01. System Overview & Deployment Topology](/docs/architecture/01-system-overview/)
- [10. Security, Formal Verification & Operations](/docs/architecture/10-security-verification-and-operations/)
- [12. Protocol Contracts, Wire Schemas & Performance Budgets](/docs/architecture/12-protocol-contracts-and-schemas/)
- [ADR-0005: @cairn/shared as the Single Source of Truth](/docs/adr/0005-shared-single-source-of-truth/)
