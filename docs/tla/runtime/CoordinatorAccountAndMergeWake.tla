---- MODULE CoordinatorAccountAndMergeWake ----
\* Formal safety model for cross-account same-harness resume, delivered wake
\* replay prevention, and merge confirmation card survival:
\*   apps/server/src/services/coordinator/thread-account.ts
\*   apps/server/src/services/coordinator/left-harness-sessions.ts
\*   apps/server/src/services/coordinator/oar-coordinator-supervisor/session-lifecycle.ts
\*   apps/server/src/services/coordinator/oar-coordinator-supervisor/turn-execution.ts
\*   apps/server/src/services/coordinator/retry.ts
\*   apps/server/src/services/coordinator/wake-state.ts
\*   apps/server/src/services/coordinator/coordinator-question-store.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "resumeAcrossAccount"  allows reusing a native session owned by another account
\*   "replayDeliveredWake"  allows replaying a failed wake that already emitted a merge card
\*   "msgClosesMergeCard"   allows an unrelated owner chat message to close a merge card
\*   "cancelParkedOnAbort"  allows turn abort/dispose to cancel a parked merge card

EXTENDS Naturals

CONSTANTS Mut

Accounts == {"a1", "a2"}

VARIABLES
  boundAcct,
  nativeAcct,
  wakeStatus,
  mergeCards,
  cardState,
  crossAccountResumed

vars == <<boundAcct, nativeAcct, wakeStatus, mergeCards, cardState, crossAccountResumed>>

Init ==
  /\ boundAcct = "a1"
  /\ nativeAcct = "none"
  /\ wakeStatus = "pending"
  /\ mergeCards = 0
  /\ cardState = "none"
  /\ crossAccountResumed = FALSE

OwnerSwitchAccount(a) ==
  /\ a \in Accounts
  /\ a /= boundAcct
  /\ boundAcct' = a
  /\ UNCHANGED <<nativeAcct, wakeStatus, mergeCards, cardState, crossAccountResumed>>

OpenTurn ==
  /\ IF nativeAcct = "none" \/ nativeAcct = boundAcct
       THEN /\ nativeAcct' = boundAcct
            /\ UNCHANGED crossAccountResumed
       ELSE IF Mut = "resumeAcrossAccount"
              THEN /\ crossAccountResumed' = TRUE
                   /\ UNCHANGED nativeAcct
              ELSE /\ nativeAcct' = boundAcct
                   /\ UNCHANGED crossAccountResumed
  /\ UNCHANGED <<boundAcct, wakeStatus, mergeCards, cardState>>

EmitMergeCardAndFail ==
  /\ wakeStatus = "pending"
  /\ nativeAcct = boundAcct
  /\ wakeStatus' = "delivered_failed"
  /\ mergeCards' = IF mergeCards < 2 THEN mergeCards + 1 ELSE 2
  /\ cardState' = "pending"
  /\ UNCHANGED <<boundAcct, nativeAcct, crossAccountResumed>>

ParkMergeCard ==
  /\ cardState = "pending"
  /\ cardState' = "parked"
  /\ UNCHANGED <<boundAcct, nativeAcct, wakeStatus, mergeCards, crossAccountResumed>>

ReplayDeliveredWake ==
  /\ Mut = "replayDeliveredWake"
  /\ wakeStatus = "delivered_failed"
  /\ cardState \in {"pending", "parked"}
  /\ mergeCards' = IF mergeCards < 2 THEN mergeCards + 1 ELSE 2
  /\ cardState' = "replaced"
  /\ wakeStatus' = "done"
  /\ UNCHANGED <<boundAcct, nativeAcct, crossAccountResumed>>

SettleDeliveredWake ==
  /\ wakeStatus = "delivered_failed"
  /\ wakeStatus' = "done"
  /\ UNCHANGED <<boundAcct, nativeAcct, mergeCards, cardState, crossAccountResumed>>

UnrelatedOwnerMessage ==
  /\ cardState \in {"pending", "parked"}
  /\ Mut = "msgClosesMergeCard"
  /\ cardState' = "cancelled_by_msg"
  /\ UNCHANGED <<boundAcct, nativeAcct, wakeStatus, mergeCards, crossAccountResumed>>

TurnAbortOrDispose ==
  /\ cardState \in {"pending", "parked"}
  /\ cardState' = IF Mut = "cancelParkedOnAbort"
                    THEN "cancelled_by_turn_end"
                    ELSE "parked"
  /\ UNCHANGED <<boundAcct, nativeAcct, wakeStatus, mergeCards, crossAccountResumed>>

OwnerAnswersMergeCard ==
  /\ cardState \in {"pending", "parked"}
  /\ cardState' = "answered"
  /\ UNCHANGED <<boundAcct, nativeAcct, wakeStatus, mergeCards, crossAccountResumed>>

Next ==
  \/ \E a \in Accounts : OwnerSwitchAccount(a)
  \/ OpenTurn
  \/ EmitMergeCardAndFail
  \/ ParkMergeCard
  \/ ReplayDeliveredWake
  \/ SettleDeliveredWake
  \/ UnrelatedOwnerMessage
  \/ TurnAbortOrDispose
  \/ OwnerAnswersMergeCard

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ boundAcct \in Accounts
  /\ nativeAcct \in Accounts \cup {"none"}
  /\ wakeStatus \in {"pending", "delivered_failed", "done"}
  /\ mergeCards \in 0..2
  /\ cardState \in {"none", "pending", "parked", "answered",
                    "cancelled_by_msg", "cancelled_by_turn_end", "replaced"}
  /\ crossAccountResumed \in BOOLEAN

NeverResumesAcrossAccounts == ~crossAccountResumed

NoDuplicateMergeCardForSameCommit == mergeCards <= 1

MergeCardSurvivesUnrelatedChatAndTurnAbort ==
  cardState \notin {"cancelled_by_msg", "cancelled_by_turn_end", "replaced"}

====
