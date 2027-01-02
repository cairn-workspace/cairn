--------------------------- MODULE TodoResolutionOwnership ---------------------------
EXTENDS TLC

CONSTANTS
  Mode,
  AllowWorkerAutoDoneZeroDiff,
  AllowClosePlanWithoutQuote,
  AllowDoneWhileUnmerged,
  AllowDoneWithPendingCard,
  AllowUnwatchedZeroDiffStuckBuilding,
  AllowLookupZeroDiffStuckBuilding,
  AllowIdleDisposeStopsCompleted

VARIABLES
  phase,
  hasChanges,
  merged,
  pendingCard,
  ownerQuoteVerified,
  wakeOutcome,
  wakeFailed,
  watched,
  workerFinished

vars == <<phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed, watched, workerFinished>>

TypeOK ==
  /\ phase \in {"building", "needs_input", "waiting_merge", "confirm", "done", "failed", "stopped"}
  /\ hasChanges \in BOOLEAN
  /\ merged \in BOOLEAN
  /\ pendingCard \in BOOLEAN
  /\ ownerQuoteVerified \in BOOLEAN
  /\ wakeOutcome \in {"none", "no_action", "reply", "ask", "pending"}
  /\ wakeFailed \in BOOLEAN
  /\ watched \in BOOLEAN
  /\ workerFinished \in BOOLEAN

Init ==
  /\ phase = "building"
  /\ hasChanges \in BOOLEAN
  /\ merged = FALSE
  /\ pendingCard \in BOOLEAN
  /\ ownerQuoteVerified = FALSE
  /\ wakeOutcome = "pending"
  /\ wakeFailed = FALSE
  /\ watched \in BOOLEAN
  /\ workerFinished = FALSE

WorkerFinishZeroDiff ==
  /\ phase = "building"
  /\ ~workerFinished
  /\ ~hasChanges
  /\ ~pendingCard
  /\ workerFinished' = TRUE
  /\ IF AllowWorkerAutoDoneZeroDiff
     THEN phase' = "done"
     ELSE IF Mode = "plan" \/ (Mode = "lookup" /\ ~AllowLookupZeroDiffStuckBuilding)
             \/ (~watched /\ ~AllowUnwatchedZeroDiffStuckBuilding)
          THEN phase' = "confirm"
          ELSE phase' = "building"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed, watched>>

WorkerFinishWithDiff ==
  /\ phase = "building"
  /\ ~workerFinished
  /\ hasChanges
  /\ ~pendingCard
  /\ workerFinished' = TRUE
  /\ phase' = "waiting_merge"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed, watched>>

WorkerDiesCancelsCard ==
  /\ phase = "building"
  /\ phase' = "failed"
  /\ pendingCard' = FALSE
  /\ UNCHANGED <<hasChanges, merged, ownerQuoteVerified, wakeOutcome, wakeFailed, watched, workerFinished>>

OwnerProvidesQuote ==
  /\ phase = "confirm"
  /\ ownerQuoteVerified' = TRUE
  /\ UNCHANGED <<phase, hasChanges, merged, pendingCard, wakeOutcome, wakeFailed, watched, workerFinished>>

OwnerSteersDuringConfirm ==
  /\ phase = "confirm"
  /\ phase' = "building"
  /\ ownerQuoteVerified' = FALSE
  /\ workerFinished' = FALSE
  /\ UNCHANGED <<hasChanges, merged, pendingCard, wakeOutcome, wakeFailed, watched>>

WakeEndsFailClosed ==
  /\ phase = "building"
  /\ ~hasChanges
  /\ ~pendingCard
  /\ (wakeFailed \/ wakeOutcome \in {"none", "no_action"})
  /\ phase' = "confirm"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed, watched, workerFinished>>

MergeLands ==
  /\ phase = "waiting_merge"
  /\ hasChanges
  /\ merged' = TRUE
  /\ UNCHANGED <<phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed, watched, workerFinished>>

CoordCompleteTask ==
  /\ phase \in {"building", "confirm", "waiting_merge", "needs_input"}
  /\ (AllowDoneWithPendingCard \/ ~pendingCard)
  /\ (AllowDoneWhileUnmerged \/ ~hasChanges \/ merged)
  /\ (AllowClosePlanWithoutQuote \/ Mode \notin {"plan", "lookup"} \/ ownerQuoteVerified)
  /\ phase' = "done"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed, watched, workerFinished>>

WakeOutcomeSet ==
  /\ wakeOutcome = "pending"
  /\ wakeOutcome' \in {"none", "no_action", "reply", "ask"}
  /\ UNCHANGED <<phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeFailed, watched, workerFinished>>

WakeFails ==
  /\ ~wakeFailed
  /\ wakeFailed' = TRUE
  /\ UNCHANGED <<phase, hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, watched, workerFinished>>

WorkerIdleDispose ==
  /\ workerFinished
  /\ phase = "building"
  /\ AllowIdleDisposeStopsCompleted
  /\ phase' = "stopped"
  /\ UNCHANGED <<hasChanges, merged, pendingCard, ownerQuoteVerified, wakeOutcome, wakeFailed, watched, workerFinished>>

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
  \/ WorkerIdleDispose

Spec == Init /\ [][Next]_vars

NoDoneWhileUnmerged ==
  phase = "done" => (~hasChanges \/ merged)

NoDoneWithPendingCard ==
  phase = "done" => ~pendingCard

PlanDoneRequiresQuote ==
  (Mode = "plan" /\ phase = "done") => ownerQuoteVerified

UnwatchedZeroDiffNotStuckBuilding ==
  (workerFinished /\ ~hasChanges /\ ~pendingCard /\ ~watched) => phase /= "building"

NoWorkerAutoDoneZeroDiff ==
  (phase = "done" /\ wakeOutcome = "pending" /\ ~wakeFailed) =>
    ((~hasChanges => FALSE) /\ (Mode = "plan" => ownerQuoteVerified))

LookupResultWaitsForOwner ==
  (Mode = "lookup" /\ workerFinished /\ ~hasChanges /\ ~pendingCard) =>
    (phase = "confirm" \/ (phase = "done" /\ ownerQuoteVerified))

IdleDisposeNeverStopsCompleted ==
  workerFinished => phase /= "stopped"

Safety ==
  /\ TypeOK
  /\ NoDoneWhileUnmerged
  /\ NoDoneWithPendingCard
  /\ PlanDoneRequiresQuote
  /\ UnwatchedZeroDiffNotStuckBuilding
  /\ LookupResultWaitsForOwner
  /\ IdleDisposeNeverStopsCompleted

=============================================================================
