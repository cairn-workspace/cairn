---- MODULE WorkerDecisionCardLifecycle ----
EXTENDS FiniteSets, Integers

CONSTANTS Mut

Views == {"chief", "task"}
Kinds == {"question", "approval", "merge"}

VARIABLES
  workerState,
  cardState,
  cardKind,
  deliveries,
  coordSynced,
  clickPending,
  deliverable,
  coordTurns

vars == <<workerState, cardState, cardKind, deliveries, coordSynced, clickPending, deliverable, coordTurns>>

Init ==
  /\ workerState = "running"
  /\ cardState = "none"
  /\ cardKind = "none"
  /\ deliveries = 0
  /\ coordSynced = TRUE
  /\ clickPending = {}
  /\ deliverable = TRUE
  /\ coordTurns = 0

OpenCard(k) ==
  /\ workerState = "running"
  /\ cardState = "none"
  /\ k \in Kinds
  /\ cardState' = "open"
  /\ cardKind' = k
  /\ coordSynced' = FALSE
  /\ UNCHANGED <<workerState, deliveries, clickPending, deliverable, coordTurns>>

StartDualClick(v) ==
  /\ v \in Views
  /\ cardState = "open"
  /\ v \notin clickPending
  /\ clickPending' = clickPending \cup {v}
  /\ UNCHANGED <<workerState, cardState, cardKind, deliveries, coordSynced, deliverable, coordTurns>>

SettleClick(v) ==
  /\ v \in clickPending
  /\ IF Mut = "noCas"
     THEN /\ cardState \in {"open", "answered"}
          /\ cardState' = "answered"
          /\ deliveries' = deliveries + 1
          /\ coordSynced' = IF Mut = "dropSync" THEN FALSE ELSE TRUE
          /\ clickPending' = clickPending \ {v}
          /\ UNCHANGED <<workerState, cardKind, deliverable, coordTurns>>
     ELSE /\ cardState = "open"
          /\ deliverable
          /\ cardState' = "answered"
          /\ IF Mut = "mergeCardToCoordinator" /\ cardKind = "merge"
             THEN /\ coordTurns' = coordTurns + 1
                  /\ UNCHANGED deliveries
             ELSE /\ deliveries' = deliveries + 1
                  /\ UNCHANGED coordTurns
          /\ coordSynced' = IF Mut = "dropSync" THEN FALSE ELSE TRUE
          /\ clickPending' = clickPending \ {v}
          /\ UNCHANGED <<workerState, cardKind, deliverable>>

\* The computer the worker ran on was removed: its session has no runner to take the answer.
RunnerRemoved ==
  /\ deliverable
  /\ deliverable' = FALSE
  /\ UNCHANGED <<workerState, cardState, cardKind, deliveries, coordSynced, clickPending, coordTurns>>

\* The answer was saved first and handing it to the worker then failed. The owner sees the error;
\* the card has to be open again, or the answer is gone and a second try is refused.
SettleClickUndelivered(v) ==
  /\ v \in clickPending
  /\ cardState = "open"
  /\ ~deliverable
  /\ Mut # "noCas"
  /\ cardState' = IF Mut = "keepAnsweredWhenUndelivered" THEN "answered" ELSE "open"
  /\ clickPending' = clickPending \ {v}
  /\ coordSynced' = (cardState' = "answered")
  /\ UNCHANGED <<workerState, cardKind, deliveries, deliverable, coordTurns>>

RejectStaleClick(v) ==
  /\ v \in clickPending
  /\ cardState # "open"
  /\ Mut # "noCas"
  /\ clickPending' = clickPending \ {v}
  /\ UNCHANGED <<workerState, cardState, cardKind, deliveries, coordSynced, deliverable, coordTurns>>

DirectOwnerMessage ==
  /\ workerState = "running"
  /\ cardState = "open"
  /\ IF cardKind # "approval" \/ Mut = "cancelApproval"
     THEN /\ cardState' = "superseded"
          /\ coordSynced' = IF Mut = "dropSync" THEN FALSE ELSE TRUE
          /\ UNCHANGED <<workerState, cardKind, deliveries, clickPending, deliverable, coordTurns>>
     ELSE UNCHANGED vars

StopWorker ==
  /\ workerState = "running"
  /\ workerState' = "stopped"
  /\ IF cardState = "open" /\ Mut # "orphanOnStop"
     THEN /\ cardState' = "cancelled"
          /\ coordSynced' = TRUE
     ELSE UNCHANGED <<cardState, coordSynced>>
  /\ UNCHANGED <<cardKind, deliveries, clickPending, deliverable, coordTurns>>

Next ==
  \/ \E k \in Kinds : OpenCard(k)
  \/ \E v \in Views : StartDualClick(v)
  \/ \E v \in Views : SettleClick(v)
  \/ \E v \in Views : SettleClickUndelivered(v)
  \/ \E v \in Views : RejectStaleClick(v)
  \/ RunnerRemoved
  \/ DirectOwnerMessage
  \/ StopWorker

Spec == Init /\ [][Next]_vars

SingleDelivery == deliveries <= 1

AnsweredMeansDelivered == cardState = "answered" => deliveries >= 1

ApprovalNotSuperseded ==
  ~(cardKind = "approval" /\ cardState = "superseded")

NoOrphanOpenCardOnStop ==
  workerState = "stopped" => cardState # "open"

CoordinatorSyncedOnTerminalCard ==
  cardState \in {"answered", "superseded"} => coordSynced = TRUE

\* An answer about a task is the Worker's, whoever put the card up. The option that merges is carried
\* out by Cairn itself and is not an answer in this model.
AnswerStartsNoCoordinatorTurn == coordTurns = 0

====
