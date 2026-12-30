---- MODULE TwoLayerOrthogonalState ----
\* Formal model of the 2-layer orthogonal task/process state machine (#8468, subsumes #8453):
\*   Layer 1 (Business State): lifecycle in {"pending", "running", "done", "failed", "stopped"}
\*                             waitReason in {"none", "owner", "system"}
\*                             pendingCard in BOOLEAN
\*   Layer 2 (Process State):  processState in {"cold", "running", "warm"}
\*
\* Core invariant:
\*   Process-layer transitions (warm -> cold eviction, crash, restart) NEVER mutate
\*   waitReason = "owner", NEVER close pendingCard while waitReason = "owner", and
\*   NEVER falsely mark lifecycle = "failed" while waitReason = "owner".
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "evictClosesCard"        reproduces #8453: warm/waiting eviction closes pendingCard
\*   "crashFailsOwnerWait"    process crash marks lifecycle = "failed" while waitReason = "owner"
\*   "reclaimDropsOwnerWait"  process eviction clears waitReason = "owner" to "none"

CONSTANTS Mut

VARIABLES
  lifecycle,
  waitReason,
  pendingCard,
  processState

vars == <<lifecycle, waitReason, pendingCard, processState>>

Init ==
  /\ lifecycle = "pending"
  /\ waitReason = "none"
  /\ pendingCard = FALSE
  /\ processState = "cold"

StartWork ==
  /\ lifecycle = "pending"
  /\ waitReason = "none"
  /\ processState = "cold"
  /\ lifecycle' = "running"
  /\ waitReason' = "none"
  /\ pendingCard' = FALSE
  /\ processState' = "running"

EnterSystemWait ==
  /\ lifecycle = "running"
  /\ waitReason = "none"
  /\ processState = "running"
  /\ lifecycle' = "running"
  /\ waitReason' = "system"
  /\ pendingCard' = pendingCard
  /\ processState' = "cold"

ResumeFromSystemWait ==
  /\ lifecycle = "running"
  /\ waitReason = "system"
  /\ processState = "cold"
  /\ lifecycle' = "running"
  /\ waitReason' = "none"
  /\ pendingCard' = pendingCard
  /\ processState' = "running"

AskOwner ==
  /\ lifecycle = "running"
  /\ waitReason = "none"
  /\ processState = "running"
  /\ lifecycle' = "running"
  /\ waitReason' = "owner"
  /\ pendingCard' = TRUE
  /\ processState' = "warm"

ProcessWarmEvict ==
  /\ processState = "warm"
  /\ processState' = "cold"
  /\ IF waitReason = "owner"
     THEN /\ lifecycle' = lifecycle
          /\ waitReason' = (IF Mut = "reclaimDropsOwnerWait" THEN "none" ELSE "owner")
          /\ pendingCard' = (IF Mut = "evictClosesCard" THEN FALSE ELSE pendingCard)
     ELSE /\ UNCHANGED <<lifecycle, waitReason, pendingCard>>

ProcessCrash ==
  /\ processState \in {"running", "warm"}
  /\ processState' = "cold"
  /\ IF waitReason = "owner"
     THEN /\ lifecycle' = (IF Mut = "crashFailsOwnerWait" THEN "failed" ELSE lifecycle)
          /\ waitReason' = "owner"
          /\ pendingCard' = pendingCard
     ELSE /\ lifecycle' = (IF lifecycle = "running" THEN "failed" ELSE lifecycle)
          /\ waitReason' = "none"
          /\ pendingCard' = FALSE

OwnerAnswer ==
  /\ lifecycle = "running"
  /\ waitReason = "owner"
  /\ pendingCard = TRUE
  /\ processState \in {"warm", "cold"}
  /\ lifecycle' = "running"
  /\ waitReason' = "none"
  /\ pendingCard' = FALSE
  /\ processState' = "running"

CompleteTask ==
  /\ lifecycle = "running"
  /\ waitReason = "none"
  /\ pendingCard = FALSE
  /\ processState = "running"
  /\ lifecycle' = "done"
  /\ waitReason' = "none"
  /\ pendingCard' = FALSE
  /\ processState' = "warm"

ExplicitOwnerStop ==
  /\ lifecycle = "running"
  /\ lifecycle' = "stopped"
  /\ waitReason' = (IF Mut = "stopKeepsSystemWait" /\ waitReason = "system" THEN "system" ELSE "none")
  /\ pendingCard' = FALSE
  /\ processState' = "cold"

Next ==
  \/ StartWork
  \/ EnterSystemWait
  \/ ResumeFromSystemWait
  \/ AskOwner
  \/ ProcessWarmEvict
  \/ ProcessCrash
  \/ OwnerAnswer
  \/ CompleteTask
  \/ ExplicitOwnerStop

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ lifecycle \in {"pending", "running", "done", "failed", "stopped"}
  /\ waitReason \in {"none", "owner", "system"}
  /\ pendingCard \in BOOLEAN
  /\ processState \in {"cold", "running", "warm"}

OwnerWaitPreservesCard ==
  waitReason = "owner" => (pendingCard = TRUE /\ lifecycle = "running")

CardOnlyWhileWaitingOwner ==
  pendingCard = TRUE => (waitReason = "owner" /\ lifecycle = "running")

NoFailedWhileOwnerWaiting ==
  ~(lifecycle = "failed" /\ waitReason = "owner")

TerminalHasNoWait ==
  lifecycle \in {"done", "failed", "stopped"} => (waitReason = "none" /\ pendingCard = FALSE)

====
