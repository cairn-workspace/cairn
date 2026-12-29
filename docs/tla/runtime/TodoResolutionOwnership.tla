--------------------------- MODULE TodoResolutionOwnership ---------------------------
EXTENDS TLC

CONSTANTS Mode, AllowWorkerAutoDoneZeroDiff, AllowClosePlanWithoutQuote, AllowDoneWhileUnmerged

VARIABLES phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed

vars == <<phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed>>

TypeOK ==
  /\ phase \in {"building", "needs_input", "waiting_merge", "confirm", "done", "failed", "stopped"}
  /\ hasChanges \in BOOLEAN
  /\ merged \in BOOLEAN
  /\ pendingCard \in BOOLEAN
  /\ ownerQuoteVerified \in BOOLEAN
  /\ wakeOutcome \in {"none", "no_action", "reply", "ask", "pending"}
  /\ wakeFailed \in BOOLEAN

Init ==
  /\ phase = "building"
  /\ hasChanges \in BOOLEAN
  /\ merged = FALSE
  /\ pendingCard \in BOOLEAN
  /\ ownerQuoteVerified = FALSE
  /\ wakeOutcome = "pending"
  /\ wakeFailed = FALSE

WorkerFinishZeroDiff ==
  /\ phase = "building"
  /\ ~hasChanges
  /\ ~pendingCard
  /\ IF AllowWorkerAutoDoneZeroDiff
     THEN phase' = "done"
     ELSE IF Mode = "plan"
          THEN phase' = "confirm"
          ELSE phase' = "building"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed>>

WorkerFinishWithDiff ==
  /\ phase = "building"
  /\ hasChanges
  /\ ~pendingCard
  /\ phase' = "waiting_merge"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed>>

WorkerDiesCancelsCard ==
  /\ phase = "building"
  /\ phase' = "failed"
  /\ pendingCard' = FALSE
  /\ UNCHANGED <<hasChanges, merged, ownerQuoteVerified, wakeOutcome, wakeFailed>>

OwnerProvidesQuote ==
  /\ phase = "confirm"
  /\ ownerQuoteVerified' = TRUE
  /\ UNCHANGED <<phase, hasChanges, merged, pendingCard, wakeOutcome, wakeFailed>>

OwnerSteersDuringConfirm ==
  /\ phase = "confirm"
  /\ phase' = "building"
  /\ ownerQuoteVerified' = FALSE
  /\ UNCHANGED <<hasChanges, merged, pendingCard, wakeOutcome, wakeFailed>>

WakeEndsFailClosed ==
  /\ phase = "building"
  /\ ~hasChanges
  /\ ~pendingCard
  /\ (wakeFailed \/ wakeOutcome \in {"none", "no_action"})
  /\ phase' = "confirm"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed>>

MergeLands ==
  /\ phase = "waiting_merge"
  /\ hasChanges
  /\ merged' = TRUE
  /\ UNCHANGED <<phase, hasChanges, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed>>

CoordCompleteTask ==
  /\ phase \in {"building", "confirm", "waiting_merge", "needs_input"}
  /\ ~pendingCard
  /\ (AllowDoneWhileUnmerged \/ ~hasChanges \/ merged)
  /\ (AllowClosePlanWithoutQuote \/ Mode /= "plan" \/ ownerQuoteVerified)
  /\ phase' = "done"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed>>

WakeOutcomeSet ==
  /\ wakeOutcome = "pending"
  /\ wakeOutcome' \in {"none", "no_action", "reply", "ask"}
  /\ UNCHANGED <<phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeFailed>>

WakeFails ==
  /\ ~wakeFailed
  /\ wakeFailed' = TRUE
  /\ UNCHANGED <<phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome>>

Next ==
  \/ WorkerFinishZeroDiff
  \/ WorkerFinishWithDiff
  \/ WorkerDiesCancelsCard
  \/ OwnerProvidesQuote
  \/ OwnerSteersDuringConfirm
  \/ WakeEndsFailClosed
  \/ MergeLands
  \/ CoordCompleteTask
  \/ WakeOutcomeSet
  \/ WakeFails

Spec == Init /\ [][Next]_vars

NoDoneWhileUnmerged ==
  phase = "done" => (~hasChanges \/ merged)

NoDoneWithPendingCard ==
  phase = "done" => ~pendingCard

PlanDoneRequiresQuote ==
  (Mode = "plan" /\ phase = "done") => ownerQuoteVerified

NoWorkerAutoDoneZeroDiff ==
  (phase = "done" /\ wakeOutcome = "pending" /\ ~wakeFailed) =>
    ((~hasChanges => FALSE) /\ (Mode = "plan" => ownerQuoteVerified))

Safety ==
  /\ TypeOK
  /\ NoDoneWhileUnmerged
  /\ NoDoneWithPendingCard
  /\ PlanDoneRequiresQuote

=============================================================================
