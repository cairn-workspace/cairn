---- MODULE WorkerDecisionCardLifecycle ----
EXTENDS FiniteSets, Integers

CONSTANTS Mut

Views == {"chief", "task"}
Kinds == {"question", "approval"}

VARIABLES
  workerState,
  cardState,
  cardKind,
  deliveries,
  coordSynced,
  clickPending

vars == <<workerState, cardState, cardKind, deliveries, coordSynced, clickPending>>

Init ==
  /\ workerState = "running"
  /\ cardState = "none"
  /\ cardKind = "none"
  /\ deliveries = 0
  /\ coordSynced = TRUE
  /\ clickPending = {}

OpenCard(k) ==
  /\ workerState = "running"
  /\ cardState = "none"
  /\ k \in Kinds
  /\ cardState' = "open"
  /\ cardKind' = k
  /\ coordSynced' = FALSE
  /\ UNCHANGED <<workerState, deliveries, clickPending>>

StartDualClick(v) ==
  /\ v \in Views
  /\ cardState = "open"
  /\ v \notin clickPending
  /\ clickPending' = clickPending \cup {v}
  /\ UNCHANGED <<workerState, cardState, cardKind, deliveries, coordSynced>>

SettleClick(v) ==
  /\ v \in clickPending
  /\ IF Mut = "noCas"
     THEN /\ cardState \in {"open", "answered"}
          /\ cardState' = "answered"
          /\ deliveries' = deliveries + 1
          /\ coordSynced' = IF Mut = "dropSync" THEN FALSE ELSE TRUE
          /\ clickPending' = clickPending \ {v}
          /\ UNCHANGED <<workerState, cardKind>>
     ELSE /\ cardState = "open"
          /\ cardState' = "answered"
          /\ deliveries' = deliveries + 1
          /\ coordSynced' = IF Mut = "dropSync" THEN FALSE ELSE TRUE
          /\ clickPending' = clickPending \ {v}
          /\ UNCHANGED <<workerState, cardKind>>

RejectStaleClick(v) ==
  /\ v \in clickPending
  /\ cardState # "open"
  /\ Mut # "noCas"
  /\ clickPending' = clickPending \ {v}
  /\ UNCHANGED <<workerState, cardState, cardKind, deliveries, coordSynced>>

DirectOwnerMessage ==
  /\ workerState = "running"
  /\ cardState = "open"
  /\ IF cardKind = "question" \/ Mut = "cancelApproval"
     THEN /\ cardState' = "superseded"
          /\ coordSynced' = IF Mut = "dropSync" THEN FALSE ELSE TRUE
          /\ UNCHANGED <<workerState, cardKind, deliveries, clickPending>>
     ELSE UNCHANGED vars

StopWorker ==
  /\ workerState = "running"
  /\ workerState' = "stopped"
  /\ IF cardState = "open" /\ Mut # "orphanOnStop"
     THEN /\ cardState' = "cancelled"
          /\ coordSynced' = TRUE
     ELSE UNCHANGED <<cardState, coordSynced>>
  /\ UNCHANGED <<cardKind, deliveries, clickPending>>

Next ==
  \/ \E k \in Kinds : OpenCard(k)
  \/ \E v \in Views : StartDualClick(v)
  \/ \E v \in Views : SettleClick(v)
  \/ \E v \in Views : RejectStaleClick(v)
  \/ DirectOwnerMessage
  \/ StopWorker

Spec == Init /\ [][Next]_vars

SingleDelivery == deliveries <= 1

ApprovalNotSuperseded ==
  ~(cardKind = "approval" /\ cardState = "superseded")

NoOrphanOpenCardOnStop ==
  workerState = "stopped" => cardState # "open"

CoordinatorSyncedOnTerminalCard ==
  cardState \in {"answered", "superseded"} => coordSynced = TRUE

====
