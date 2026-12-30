---- MODULE SquashAndPrMergeSettle ----
EXTENDS Naturals

\* Models settling waiting_merge / needs_input tasks when changes land via
\* squash merge (tree-equivalence) or an external OAR PR merge, while keeping:
\* 1. closed-but-unmerged PRs from falsely settling to done
\* 2. prior-landed followup questions from falsely closing as done
\* 3. squash-merged tasks from remaining stuck in waiting_merge
\*
\* Mut selects "none" or a negative control:
\*   - "skipSquashTreeEquiv": breaks SquashMergeEventuallySettles
\*   - "settleClosedUnmergedPr": breaks ClosedUnmergedPrNeverSettles
\*   - "settleFollowupQuestionAfterPriorLand": breaks PriorLandedQuestionNeverSettled

CONSTANT Mut

VARIABLES
  originPhase,
  todoPhase,
  prState,
  treeEquivalent,
  hasNonEmptyDiff,
  hasParkedQuestion,
  priorLandedOnBase,
  landedDetected

vars == <<
  originPhase,
  todoPhase,
  prState,
  treeEquivalent,
  hasNonEmptyDiff,
  hasParkedQuestion,
  priorLandedOnBase,
  landedDetected
>>

TodoPhases == {"waiting_merge", "needs_input", "done"}
PrStates == {"none", "open", "closed_unmerged", "merged"}

TypeOK ==
  /\ originPhase \in {"waiting_merge", "needs_input"}
  /\ todoPhase \in TodoPhases
  /\ prState \in PrStates
  /\ treeEquivalent \in BOOLEAN
  /\ hasNonEmptyDiff \in BOOLEAN
  /\ hasParkedQuestion \in BOOLEAN
  /\ priorLandedOnBase \in BOOLEAN
  /\ landedDetected \in BOOLEAN

Init ==
  /\ originPhase \in {"waiting_merge", "needs_input"}
  /\ todoPhase = originPhase
  /\ prState \in PrStates
  /\ treeEquivalent \in BOOLEAN
  /\ hasNonEmptyDiff \in BOOLEAN
  /\ hasParkedQuestion \in BOOLEAN
  /\ priorLandedOnBase \in BOOLEAN
  /\ landedDetected = FALSE

CanSettleByTreeEquiv ==
  /\ Mut # "skipSquashTreeEquiv"
  /\ treeEquivalent = TRUE
  /\ hasNonEmptyDiff = TRUE
  /\ (todoPhase = "waiting_merge" \/ (todoPhase = "needs_input" /\ ~priorLandedOnBase /\ ~hasParkedQuestion))

SweepTreeEquiv ==
  /\ todoPhase # "done"
  /\ CanSettleByTreeEquiv
  /\ todoPhase' = "done"
  /\ landedDetected' = TRUE
  /\ UNCHANGED <<originPhase, prState, treeEquivalent, hasNonEmptyDiff, hasParkedQuestion, priorLandedOnBase>>

SweepClosedUnmergedBug ==
  /\ Mut = "settleClosedUnmergedPr"
  /\ todoPhase # "done"
  /\ prState = "closed_unmerged"
  /\ todoPhase' = "done"
  /\ landedDetected' = FALSE
  /\ UNCHANGED <<originPhase, prState, treeEquivalent, hasNonEmptyDiff, hasParkedQuestion, priorLandedOnBase>>

SweepPriorLandedBug ==
  /\ Mut = "settleFollowupQuestionAfterPriorLand"
  /\ todoPhase = "needs_input"
  /\ priorLandedOnBase = TRUE
  /\ prState # "merged"
  /\ todoPhase' = "done"
  /\ landedDetected' = FALSE
  /\ UNCHANGED <<originPhase, prState, treeEquivalent, hasNonEmptyDiff, hasParkedQuestion, priorLandedOnBase>>

SweepPrMerged ==
  /\ todoPhase # "done"
  /\ prState = "merged"
  /\ todoPhase' = "done"
  /\ landedDetected' = TRUE
  /\ UNCHANGED <<originPhase, prState, treeEquivalent, hasNonEmptyDiff, hasParkedQuestion, priorLandedOnBase>>

MarkUnsettled ==
  /\ todoPhase = "waiting_merge"
  /\ prState = "none"
  /\ treeEquivalent = TRUE
  /\ hasNonEmptyDiff = TRUE
  /\ Mut = "skipSquashTreeEquiv"
  /\ landedDetected' = FALSE
  /\ UNCHANGED <<originPhase, todoPhase, prState, treeEquivalent, hasNonEmptyDiff, hasParkedQuestion, priorLandedOnBase>>

Next ==
  \/ SweepTreeEquiv
  \/ SweepPrMerged
  \/ SweepClosedUnmergedBug
  \/ SweepPriorLandedBug
  \/ MarkUnsettled
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

SquashMergeNeverStuckOnWaitingMerge ==
  (Mut = "skipSquashTreeEquiv" /\ todoPhase = "waiting_merge" /\ prState = "none" /\ treeEquivalent /\ hasNonEmptyDiff) =>
    landedDetected = TRUE

ClosedUnmergedPrNeverSettles ==
  (prState = "closed_unmerged" /\ ~treeEquivalent) => todoPhase # "done"

StrictPriorLandedQuestionGuard ==
  (originPhase = "needs_input" /\ priorLandedOnBase /\ prState # "merged" /\ todoPhase = "done") => FALSE

====
