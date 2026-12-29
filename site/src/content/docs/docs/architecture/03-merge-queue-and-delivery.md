---
title: "03. Merge Queue & Delivery Pipeline"
description: "Irreversible merges never happen silently behind the owner's back. Cairn enforces one active merge per target branch per project, binds owner confirmation ca..."
---

Irreversible merges never happen silently behind the owner's back. Cairn enforces one active merge per target branch per project, binds owner confirmation cards to an exact commit SHA, and relies on daemon-verified git receipts rather than model self-reports.

## Commit-Bound Merge Sequence

```mermaid
sequenceDiagram
  participant W as Worker Session
  participant R as Runner (oar-git-receipt)
  participant S as Server (task-ship / merge-queue)
  participant O as Owner (Web / nsh / Chat App)

  W->>R: Finish edits and run checks
  R->>R: Push branch and compute GitReceipt (head SHA, base SHA, diff)
  R-->>S: Attach authoritative GitReceipt
  S->>O: Create ask_user merge card bound to mergeSessionId and exact commit SHA
  Note over S,O: Newer commits retire the stale card and ask again
  O->>S: Click Confirm Merge (via answerChiefQuestion)
  S->>S: startConfirmedMerge checks head SHA and enqueues in merge-queue
  S->>R: Execute target branch catch-up or merge step
  R-->>S: Push / merge confirmation receipt
  S->>S: Settle todo to done and advanceMergeQueues
```

## Core Components

| Module | Responsibility |
|---|---|
| `apps/daemon/src/oar-git-receipt.ts`, `apps/daemon/src/oar-git-receipt/` | Collects verifiable git state (`build-receipt.ts`, `remote-git.ts`, `remote-landing.ts`, `custom-ship.ts`) |
| `apps/server/src/services/tasks/merge-confirm.ts` | Builds commit-bound merge cards (`mergeCardOf`) and validates approvals (`startConfirmedMerge`) |
| `apps/server/src/services/tasks/merge-queue.ts` | Serializes merges per project target branch; settles cancelled or stopped merges |
| `apps/server/src/services/tasks/task-ship.ts` | Plans and relays ship/merge instructions to the owning worker session |
| `apps/server/src/services/projects/main-catch-up.ts` | Runs test merges against moved base branches and detects conflicts before landing |
| `apps/server/src/services/tasks/build-pr-probe.ts`, `thread-pr.ts` | Tracks external GitHub PRs and links PR status back to task threads |
| `apps/server/src/services/integrations/autonomous-merge.ts` | Optional scoped autonomous merge path when explicitly configured on a project |

## Invariants

1. **One merge per target branch**: `apps/server/src/services/tasks/merge-queue.ts` guarantees two tasks in the same project never race the same base branch simultaneously.
2. **Stale approvals merge nothing**: Confirming an older card after new commits arrive is rejected because `mergeSessionId` and commit SHA are checked atomically inside `answerChiefQuestion`.
3. **Receipts over prose**: Delivery truth comes from `GitReceipt` produced by `apps/daemon/src/oar-git-receipt.ts` rather than parsing free-form assistant text.
4. **Clean stop and archive teardown**: Stopping, archiving, or disposing a session triggers `endMergeOfStoppedSession`, `settleStoppedMerge`, and `advanceMergeQueues` so queued tasks never deadlock behind a dead runner.
5. **Formal verification backing**: The repository's own landing gate invariants are modeled in `docs/tla/merge-gate/` (`MergeGate.tla`, `LocalLanding.tla`) and enforced by `scripts/ops/landing/land.mjs`.

## Failure Handling

- **Base branch moved**: `main-catch-up.ts` runs `testMerge` and hands a conflict summary back to the worker when rebase or conflict resolution is required.
- **Unreachable runner**: Merge instructions fail gracefully without dropping the task from `waiting_merge` until resolved or stopped.
- **Contained branches and squash merges**: When `git merge-base --is-ancestor` misses because a branch landed via squash merge or Merge Queue, `workspace-test-merge.ts` and `remote-landing.ts` verify `git merge-tree --write-tree` tree-equivalence against `baseSha^{tree}` with non-empty change guards (rejecting empty commits and changes already present before ship) and settle the task cleanly to `done`, closing stale merge cards and chief watches.
- **OAR Worker PR tracking**: `worker-todo-sync-lifecycle.ts` records matching GitHub PR URLs on `session.ship` targeting the task branch (keeping `shipLandedOnBase` false), and `pr-autofix.ts` polls those OAR session PRs directly (without inserting into the legacy `thread_pr` table) to settle `waiting_merge` and `needs_input` tasks to `done` only when GitHub reports `merged: true` and no newer unshipped commit exists — never on `closed` unmerged PRs. `SquashAndPrMergeSettle.tla` models these invariants with three `Mut` negative controls.

## Related Decisions

- [Landing runbook](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/landing.md)
