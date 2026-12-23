---
title: "ADR-0007: Commit-Bound Merge Confirmation Card Over Auto-Ship"
description: "In multi-agent workflows, a task can push new commits while the owner is still reviewing an older summary or approval message in a browser tab or chat app. C..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [03. Merge Queue & Delivery Pipeline](/docs/architecture/03-merge-queue-and-delivery/)

## Context

In multi-agent workflows, a task can push new commits while the owner is still reviewing an older summary or approval message in a browser tab or chat app. Clicking "Merge" on a stale card or letting agents auto-merge unreviewed code risks shipping unapproved changes.

## Decision

Require interactive merges to originate from one commit-bound merge confirmation card (`apps/server/src/services/tasks/merge-confirm.ts`) created from an authoritative daemon `GitReceipt` (`apps/daemon/src/oar-git-receipt.ts`). Every confirmation routes through `answerChiefQuestion` and verifies `mergeSessionId` and exact commit SHA; newer commits automatically retire stale cards.

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Commit-bound merge card | Works identically on Web, nsh, Slack, and WeChat; stale clicks merge nothing | One extra prompt when new commits land | **Chosen** |
| Separate UI Ship button bypassing Coordinator | Familiar legacy button | Divergent merge paths across clients and chat apps; stale-state race | Rejected |
| Blind auto-merge by agent | Maximum automation | Violates Cairn's human-gate principle for irreversible actions | Rejected |

## Consequences

- One canonical merge confirmation path serves every client and IM channel.
- Stale notifications or chat buttons cannot merge newer commits accidentally.
- Optional scoped autonomous merge exists strictly when explicitly opted in per project (`apps/server/src/services/integrations/autonomous-merge.ts`).

## Verification

- `apps/server/test/coordinator-questions-merge-confirm.test.ts` verifies stale card retirement and single-path confirmation.
- `docs/tla/merge-gate/MergeGate.tla` formally verifies bound review head invariants.
