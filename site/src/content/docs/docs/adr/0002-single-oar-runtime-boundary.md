---
title: "ADR-0002: Isolate @botiverse/oar Behind One Runtime Seam"
description: "Cairn drives multiple coding-agent harnesses (Claude Code, Codex, pi, ACP tools) built atop @botiverse/oar. Importing upstream SDK types and CLI invocation d..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [05. OAR Runtime & Harness Boundary](/docs/architecture/05-oar-runtime-and-harnesses/)

## Context

Cairn drives multiple coding-agent harnesses (Claude Code, Codex, pi, ACP tools) built atop `@botiverse/oar`. Importing upstream SDK types and CLI invocation details across `apps/server` and `apps/daemon` causes churn on every upstream upgrade and risks inconsistent tool-output caps and account isolation.

## Decision

Route every `@botiverse/oar` import, harness discovery lookup, managed install, ACP adapter, and 8 KB MCP result gate through `packages/oar-runtime`.

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Single `packages/oar-runtime` seam | One upgrade surface; uniform MCP gate and account env isolation; machine-checkable boundary | Adds thin translation helpers | **Chosen** |
| Direct `@botiverse/oar` imports in server & daemon | Fewer indirections initially | Upstream upgrades touch dozens of files; inconsistent env/gate behavior | Rejected |

## Consequences

- `apps/server` and `apps/daemon` stay insulated from upstream SDK churn.
- Every gated MCP tool inherits identical 8 KB truncation, JMESPath slicing, and 3-strike futility circuit breaking (`packages/oar-runtime/src/mcp-result-gate.ts`).

## Verification

- `scripts/gates/oar-boundary-gate.mjs` blocks unauthorized boundary crossings and checks parity with `OAR_HARNESS_CATALOG`.
- `scripts/gates/oar-zero-stale-scan.mjs` and `scripts/ops/quality/oar-drift-audit.mjs` verify zero stale or unclassified upstream symbols.
