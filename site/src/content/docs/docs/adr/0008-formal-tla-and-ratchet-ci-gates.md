---
title: "ADR-0008: TLA+ Models & Ratchet CI Gates"
description: "Because Cairn is developed heavily by concurrent AI agents, prose guidelines alone decay quickly: rules get skipped, hotspot files grow, duplicate constants..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [10. Security, Formal Verification & Operations](/docs/architecture/10-security-verification-and-operations/)

## Context

Because Cairn is developed heavily by concurrent AI agents, prose guidelines alone decay quickly: rules get skipped, hotspot files grow, duplicate constants reappear, and documentation drifts from source paths.

## Decision

Enforce structural, security, lifecycle, and documentation invariants as automated CI gates and downward-only ratchets (`scripts/gates/`), backed by TLA+ formal models (`docs/tla/`) for high-risk concurrency protocols (merge gate, step claims, follow-ups, PTYs, worktree placement).

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Automated ratchets + TLA+ + merge queue | Catches regressions deterministically before landing; scales across parallel agents | Up-front investment writing gates and negative controls | **Chosen** |
| Prose guidelines + manual review alone | Low initial setup | High drift rate under concurrent agent development | Rejected |

## Consequences

- Every regression test must fail on parent source (`scripts/testing/red-on-parent.mjs`).
- Documentation path accuracy, EN/ZH parity, site sync, and Mermaid rendering are enforced by `scripts/gates/docs-path-gate.mjs`.
- New source comments are blocked unless justified with a `Comment-Exception:` trailer (`scripts/gates/comment-source-gate.mjs`).

## Verification

- `.github/workflows/ci.yml` executes the full ratchet and `ops-tests` suites on every PR and merge queue entry.
- `scripts/ops/quality/run-s175-gates.mjs` checks feature inventory, simulation, and mutation coverage.
