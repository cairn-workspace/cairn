---- MODULE CoordinatorAskUserAnswerReplay ----
\* Formal safety model for preserving and replaying Coordinator ask_user owner
\* answers across hot-hold quota auto-switch, all-accounts-exhausted retry/sweep,
\* and parked question settlement:
\*   apps/server/src/runtime/coordinator/settled-worker-decisions.ts
\*   apps/server/src/runtime/coordinator/oar-coordinator-supervisor/ask-user-recovery.ts
\*   apps/server/src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts
\*   apps/server/src/runtime/coordinator/oar-coordinator-supervisor/turn-execution.ts
\*   apps/server/src/runtime/coordinator/retry.ts
\*   apps/server/src/runtime/coordinator/messages.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "dropOnHotHoldSwitch"  drops the hot-hold answer on quota switch (pre-#8957 bug)
\*   "duplicateReplay"      re-enqueues a resumed turn even after the answer was parked

EXTENDS Naturals

CONSTANTS Mut

VARIABLES
  cardState,
  turnState,
  postProgress,
  answerDelivered,
  replayCount,
  durableError,
  handoffVisible

vars == <<cardState, turnState, postProgress, answerDelivered, replayCount, durableError, handoffVisible>>

Init ==
  /\ cardState = "none"
  /\ turnState = "running"
  /\ postProgress = FALSE
  /\ answerDelivered = FALSE
  /\ replayCount = 0
  /\ durableError = FALSE
  /\ handoffVisible = FALSE

AskUserHotHold ==
  /\ cardState = "none"
  /\ turnState = "running"
  /\ cardState' = "hot_pending"
  /\ UNCHANGED <<turnState, postProgress, answerDelivered, replayCount, durableError, handoffVisible>>

ParkQuestion ==
  /\ cardState = "hot_pending"
  /\ turnState = "running"
  /\ cardState' = "parked_pending"
  /\ turnState' = "idle"
  /\ UNCHANGED <<postProgress, answerDelivered, replayCount, durableError, handoffVisible>>

AnswerHotHold ==
  /\ cardState = "hot_pending"
  /\ turnState = "running"
  /\ cardState' = "hot_answered"
  /\ handoffVisible' = TRUE
  /\ UNCHANGED <<turnState, postProgress, answerDelivered, replayCount, durableError>>

AnswerParked ==
  /\ cardState = "parked_pending"
  /\ turnState = "idle"
  /\ cardState' = "parked_answered"
  /\ turnState' = "queued_replay"
  /\ replayCount' = replayCount + 1
  /\ handoffVisible' = TRUE
  /\ UNCHANGED <<postProgress, answerDelivered, durableError>>

PostAnswerProgress ==
  /\ cardState = "hot_answered"
  /\ turnState = "running"
  /\ ~postProgress
  /\ postProgress' = TRUE
  /\ answerDelivered' = TRUE
  /\ UNCHANGED <<cardState, turnState, replayCount, durableError, handoffVisible>>

CompleteTurn ==
  /\ turnState = "running"
  /\ turnState' = "completed"
  /\ answerDelivered' = IF cardState \in {"hot_answered", "parked_answered"} THEN TRUE ELSE answerDelivered
  /\ UNCHANGED <<cardState, postProgress, replayCount, durableError, handoffVisible>>

QuotaFailHealthySwitch ==
  /\ turnState = "running"
  /\ cardState = "hot_answered"
  /\ ~postProgress
  /\ replayCount = 0
  /\ IF Mut = "dropOnHotHoldSwitch" THEN
       /\ turnState' = "failed_swallowed"
       /\ UNCHANGED <<cardState, postProgress, answerDelivered, replayCount, durableError, handoffVisible>>
     ELSE
       /\ turnState' = "running"
       /\ replayCount' = replayCount + 1
       /\ answerDelivered' = TRUE
       /\ UNCHANGED <<cardState, postProgress, durableError, handoffVisible>>

QuotaFailAllExhausted ==
  /\ turnState = "running"
  /\ cardState = "hot_answered"
  /\ ~postProgress
  /\ replayCount = 0
  /\ turnState' = "failed_exhausted"
  /\ durableError' = TRUE
  /\ UNCHANGED <<cardState, postProgress, answerDelivered, replayCount, handoffVisible>>

RetryOrSweepFailedTurn ==
  /\ turnState = "failed_exhausted"
  /\ durableError
  /\ cardState = "hot_answered"
  /\ turnState' = "queued_replay"
  /\ durableError' = FALSE
  /\ replayCount' = replayCount + 1
  /\ UNCHANGED <<cardState, postProgress, answerDelivered, handoffVisible>>

DuplicateParkedReplayBug ==
  /\ Mut = "duplicateReplay"
  /\ cardState = "parked_answered"
  /\ turnState = "queued_replay"
  /\ replayCount' = replayCount + 1
  /\ UNCHANGED <<cardState, turnState, postProgress, answerDelivered, durableError, handoffVisible>>

RunQueuedReplay ==
  /\ turnState = "queued_replay"
  /\ turnState' = "completed"
  /\ answerDelivered' = TRUE
  /\ UNCHANGED <<cardState, postProgress, replayCount, durableError, handoffVisible>>

Next ==
  \/ AskUserHotHold
  \/ ParkQuestion
  \/ AnswerHotHold
  \/ AnswerParked
  \/ PostAnswerProgress
  \/ CompleteTurn
  \/ QuotaFailHealthySwitch
  \/ QuotaFailAllExhausted
  \/ RetryOrSweepFailedTurn
  \/ DuplicateParkedReplayBug
  \/ RunQueuedReplay

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cardState \in {"none", "hot_pending", "parked_pending", "hot_answered", "parked_answered"}
  /\ turnState \in {"running", "idle", "queued_replay", "failed_exhausted", "failed_swallowed", "completed"}
  /\ postProgress \in BOOLEAN
  /\ answerDelivered \in BOOLEAN
  /\ replayCount \in 0..2
  /\ durableError \in BOOLEAN
  /\ handoffVisible \in BOOLEAN

NoSwallowedOwnerAnswer ==
  turnState /= "failed_swallowed"

NoDuplicateReplay ==
  replayCount <= 1

AnsweredCardAlwaysHandoffVisible ==
  (cardState \in {"hot_answered", "parked_answered"}) => handoffVisible

====
