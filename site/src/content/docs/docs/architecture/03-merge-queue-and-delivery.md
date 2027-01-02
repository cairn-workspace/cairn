---
title: "03. Landing Authorization & Delivery Pipeline"
description: "Irreversible merges never happen silently behind the owner's back. Cairn decouples landing authorization from merge execution: owner confirmation cards bind..."
---

Irreversible merges never happen silently behind the owner's back. Cairn decouples **landing authorization** from **merge execution**: owner confirmation cards bind strictly to an exact commit SHA, Cairn dispatches approved landing directly to the owning worker without a competing per-project serial merge queue, and settlement trusts only daemon-verified git receipts and forge PR merge truth rather than model self-reports.

## Commit-Bound Landing Sequence

```mermaid
sequenceDiagram
  participant W as Worker Session
  participant R as Runner (oar-git-receipt)
  participant S as Server (merge-confirm / task-ship)
  participant O as Owner (Web / nsh / Chat App)

  W->>R: Finish edits and run checks
  R->>R: Push task branch and compute GitReceipt (head SHA, base SHA, diff)
  R-->>S: Attach authoritative GitReceipt
  S->>O: Create ask_user merge card bound to mergeSessionId and exact commit SHA
  Note over S,O: Newer commits retire the stale card and ask again
  O->>S: Click Confirm Merge (via answerChiefQuestion)
  S->>S: startConfirmedMerge checks exact head SHA and persists ownerMessageId
  S->>R: Dispatch repo-owned landing (land script, GitHub Merge Queue, or PR merge)
  R-->>S: Push / merge confirmation receipt or PR merged truth
  S->>S: Settle todo to done and reconcile stopped/dead shipping sessions
```

## Core Components

| Module | Responsibility |
|---|---|
| `apps/daemon/src/oar-git-receipt.ts`, `apps/daemon/src/oar-git-receipt/` | Collects verifiable git state (`build-receipt.ts`, `remote-git.ts`, `remote-landing.ts`, `custom-ship.ts`) |
| `apps/server/src/runtime/coordinator/merge-authority.ts` | Verifies owner approval quote (`ownerQuote`) before authorizing landing |
| `apps/server/src/runtime/tasks/merge-confirm.ts` | Builds commit-bound merge cards (`mergeCardOf`) and validates approvals (`startConfirmedMerge`) |
| `apps/server/src/runtime/tasks/task-ship.ts` | Validates exact `headSha` (`409 head-moved` on drift), dispatches repo-owned landing instructions to the owning worker, and runs idempotent restart/stop reconciliation (`advanceMergeQueues`) |
| `apps/server/src/state/projects/main-catch-up.ts` | Runs test merges against moved base branches and detects conflicts before landing |
| `apps/server/src/runtime/tasks/pr-autofix.ts`, `build-pr-probe.ts`, `thread-pr.ts` | Tracks external GitHub PRs and settles `waiting_merge` / `needs_input` tasks on objective `merged: true` truth |

## Invariants

1. **Repo-owned queuing and landing (no competing Cairn merge queue)**: Cairn does not serialize merges in an internal per-project queue (`merge-queue.ts` is retired) and never prescribes direct pushes to protected base branches in `buildDefaultShipPrompt`. Queuing, checks, and merging run exclusively through the repository's own mechanism (repo landing script, GitHub Merge Queue, or forge PR merge).
2. **Stale approvals merge nothing**: Confirming an older card after new commits arrive is rejected (`409 head-moved`) because `mergeSessionId` and exact commit SHA are checked atomically inside `answerChiefQuestion` and `startOarSessionShip`.
3. **Any other answer is the Worker's**: Only the option that merges is carried out by Cairn. Every other answer on a merge card, including the owner's own words, goes to the Worker of that task (`settleQuestionCard`); no Coordinator turn starts. Words on a merge card never count as an approval.
4. **Receipts over prose**: Delivery truth comes from `GitReceipt` produced by `apps/daemon/src/oar-git-receipt.ts` and forge PR `merged: true` status rather than parsing free-form assistant text.
5. **Idempotent restart, stop, and archive reconciliation**: Stopping, archiving, or disposing a session triggers `settleStoppedMerge` and `advanceMergeQueues` to clear any legacy `queued` rows and settle dead/archived `shipping` sessions solely from objective Git/PR state.
6. **Formal verification backing**: Current squash and PR landing settlement invariants are modeled in `docs/tla/runtime/SquashAndPrMergeSettle.tla`, and merge-queue safety is checked by `scripts/ops/landing/merge-queue-invariants.test.mjs`. `docs/tla/merge-gate/` (`MergeGate.tla`, `LocalLanding.tla`) holds retired pre-queue local-gate models (`"retired"` in `coverage.json`).

## Failure Handling

- **Base branch moved**: `main-catch-up.ts` runs `testMerge` and hands a conflict summary back to the worker when rebase or conflict resolution is required.
- **Unreachable runner**: Landing instructions fail gracefully without dropping the task from `waiting_merge` until resolved or stopped.
- **Contained branches and squash merges**: When `git merge-base --is-ancestor` misses because a branch landed via squash merge or Merge Queue, `workspace-test-merge.ts` and `remote-landing.ts` verify `git merge-tree --write-tree` tree-equivalence against `baseSha^{tree}` with non-empty change guards (rejecting empty commits and changes already present before ship) and settle the task cleanly to `done`, closing stale merge cards and chief watches.
- **OAR Worker PR tracking**: `worker-todo-sync-lifecycle.ts` records matching GitHub PR URLs on `session.ship` targeting the task branch (keeping `shipLandedOnBase` false), and `pr-autofix.ts` polls those OAR session PRs directly (without inserting into the legacy `thread_pr` table) to settle `waiting_merge` and `needs_input` tasks to `done` only when GitHub reports `merged: true` and no newer unshipped commit exists — never on `closed` unmerged PRs. `SquashAndPrMergeSettle.tla` models these invariants with three `Mut` negative controls.

## Related Decisions

- [Landing runbook](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/landing.md)
