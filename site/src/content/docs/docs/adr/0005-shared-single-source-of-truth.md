---
title: "ADR-0005: @cairn/shared as the Single Source of Truth"
description: "Across apps/server, apps/daemon, apps/web, apps/nsh, and site, duplicated enums, phase arrays, HTTP headers, timeout literals, regexes, and brand URLs repeat..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [06. Models, Accounts, Quota & Routing](/docs/architecture/06-models-accounts-and-routing/), [07. Storage, Memory, AutoDream & Skills](/docs/architecture/07-storage-memory-and-skills/)

## Context

Across `apps/server`, `apps/daemon`, `apps/web`, `apps/nsh`, and `site`, duplicated enums, phase arrays, HTTP headers, timeout literals, regexes, and brand URLs repeatedly drifted out of sync and caused subtle bugs (such as reclaiming wrong workspaces or disagreeing on superseded memory bullets).

## Decision

Place all cross-package contracts, semantic enum helpers (`packages/shared/src/phase.ts`), protocol headers/markers (`packages/shared/src/protocol/`), shared regexes/patterns, and public site config (`packages/shared/src/data/site-config.json`) in `packages/shared`. Consume them directly rather than duplicating literals in downstream apps.

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Shared package + contract gates | Compile-time safety + zero behavioral drift | Minor coordination when adding shared exports | **Chosen** |
| Copy constants per app | Independent builds | Repeated semantic drift bugs across server, daemon, web, and nsh | Rejected |

## Consequences

- `packages/shared` must remain free of imports from `apps/*` and `packages/oar-runtime`.
- Semantic helpers such as `isEndedPhase`, `isTerminalTodoPhase`, and `isSettledTodoPhase` replace ad-hoc local arrays everywhere.

## Verification

- `scripts/gates/magic-constants-gate.mjs` blocks duplicate protocol and limit literals.
- `scripts/gates/site-config-gate.test.mjs` verifies brand/repo URL alignment across `site`, READMEs, and workflows.
- `scripts/gates/import-cycle-gate.mjs` prevents circular dependencies.
