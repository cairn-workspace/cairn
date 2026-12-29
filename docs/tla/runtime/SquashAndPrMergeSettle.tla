---- MODULE SquashAndPrMergeSettle ----
EXTENDS Naturals

\* Models settling waiting_merge and needs_input OAR tasks after:
\* 1. Squash/Merge-Queue tree-equivalence landing (mergedTree = baseTree with
\*    non-empty branch change guard headTree # mergeBaseTree).
\* 2. OAR PR merge via session.ship.prUrl (merged = TRUE settles; closed
\*    unmerged PR is ignored).
\* 3. Safe needs_input settlement only when hasChanges, not already landed on
\*    base, and no pending parked interactive question exists; settlement also
\*    closes stale merge cards and clears chief watches.
\*
\* Mut selects "none" or a negative control:
\*   - "noEmptyChangeGuard": breaks EmptyBranchNeverFalseContained
\*   - "settleClosedUnmergedPr": breaks ClosedUnmergedPrNeverSettles
\*   - "settleNeedsInputWithPendingQuestion": breaks PendingQuestionBlocksNeedsInputSettle

CONSTANT Mut

VARIABLES
  initialPhase,
  phase,
  hasChanges,
  shipLandedOnBase,
  hasPendingQuestion,
  branchHasNetDiff,
  mergedTreeEqBase,
  prState,
  mergeCardOpen,
  chiefWatchActive,
  settledBy

vars == <<
  initialPhase,
  phase,
  hasChanges,
  shipLandedOnBase,
  hasPendingQuestion,
  branchHasNetDiff,
  mergedTreeEqBase,
  prState,
  mergeCardOpen,
  chiefWatchActive,
  settledBy
>>

Init ==
  /\ initialPhase \in {"waiting_merge", "needs_input"}
  /\ phase = initialPhase
  /\ hasChanges \in BOOLEAN
  /\ shipLandedOnBase \in BOOLEAN
  /\ hasPendingQuestion \in BOOLEAN
  /\ branchHasNetDiff \in BOOLEAN
  /\ mergedTreeEqBase \in BOOLEAN
  /\ prState \in {"none", "open", "merged", "closed_unmerged"}
  /\ mergeCardOpen = (initialPhase = "waiting_merge")
  /\ chiefWatchActive = TRUE
  /\ settledBy = "none"

CanSettlePhase ==
  /\ hasChanges = TRUE
  /\ \/ phase = "waiting_merge"
     \/ /\ phase = "needs_input"
        /\ shipLandedOnBase = FALSE
        /\ (Mut = "settleNeedsInputWithPendingQuestion" \/ hasPendingQuestion = FALSE)

SettleBySquashTree ==
  /\ settledBy = "none"
  /\ CanSettlePhase
  /\ mergedTreeEqBase = TRUE
  /\ (Mut = "noEmptyChangeGuard" \/ branchHasNetDiff = TRUE)
  /\ phase' = "done"
  /\ mergeCardOpen' = FALSE
  /\ chiefWatchActive' = FALSE
  /\ settledBy' = "squash_tree"
  /\ UNCHANGED <<initialPhase, hasChanges, shipLandedOnBase, hasPendingQuestion, branchHasNetDiff, mergedTreeEqBase, prState>>

SettleByOarPr ==
  /\ settledBy = "none"
  /\ CanSettlePhase
  /\ (prState = "merged" \/ (Mut = "settleClosedUnmergedPr" /\ prState = "closed_unmerged"))
  /\ phase' = "done"
  /\ mergeCardOpen' = FALSE
  /\ chiefWatchActive' = FALSE
  /\ settledBy' = "oar_pr"
  /\ UNCHANGED <<initialPhase, hasChanges, shipLandedOnBase, hasPendingQuestion, branchHasNetDiff, mergedTreeEqBase, prState>>

Stutter ==
  UNCHANGED vars

Next ==
  \/ SettleBySquashTree
  \/ SettleByOarPr
  \/ Stutter

Spec == Init /\ [][Next]_vars

EmptyBranchNeverFalseContained ==
  settledBy = "squash_tree" => branchHasNetDiff = TRUE

ClosedUnmergedPrNeverSettles ==
  settledBy = "oar_pr" => prState = "merged"

PendingQuestionBlocksNeedsInputSettle ==
  (initialPhase = "needs_input" /\ hasPendingQuestion = TRUE) => settledBy = "none"

SettledClosesMergeCardAndWatch ==
  phase = "done" => (mergeCardOpen = FALSE /\ chiefWatchActive = FALSE)

====
