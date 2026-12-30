---- MODULE BrowserActivityLifecycle ----
\* Formal lifecycle model for Cairn browser:<chiefId> live tool activity leases
\* (apps/server/src/services/agent-browser-computer.ts).

\* Negative controls (Mut): "dropTodoOnUntaggedOverlap", "keepTimerOnSettle", "keepLeaseOnRepin".

EXTENDS Integers

CONSTANT Mut

Machines == {"m1", "m2"}
LeaseStates == {"none", "active", "idle_grace", "settled"}
LeaseMachines == {"none", "m1", "m2"}
MaxActiveCalls == 2

VARIABLES
  pinnedMachine,
  leaseState,
  leaseMachine,
  activeCalls,
  hasTitle,
  hasTodo,
  timerArmed

vars == <<pinnedMachine, leaseState, leaseMachine, activeCalls, hasTitle, hasTodo, timerArmed>>

CanReuseLease ==
  /\ leaseMachine = pinnedMachine
  /\ leaseState \in {"active", "idle_grace"}

Init ==
  /\ pinnedMachine \in Machines
  /\ leaseState = "none"
  /\ leaseMachine = "none"
  /\ activeCalls = 0
  /\ hasTitle = FALSE
  /\ hasTodo = FALSE
  /\ timerArmed = FALSE

BeginTagged ==
  /\ activeCalls < MaxActiveCalls
  /\ leaseState' = "active"
  /\ leaseMachine' = pinnedMachine
  /\ activeCalls' = IF CanReuseLease THEN activeCalls + 1 ELSE 1
  /\ hasTitle' = TRUE
  /\ hasTodo' = TRUE
  /\ timerArmed' = FALSE
  /\ UNCHANGED pinnedMachine

BeginUntagged ==
  /\ activeCalls < MaxActiveCalls
  /\ leaseState' = "active"
  /\ leaseMachine' = pinnedMachine
  /\ activeCalls' = IF CanReuseLease THEN activeCalls + 1 ELSE 1
  /\ hasTitle' = IF CanReuseLease THEN hasTitle ELSE FALSE
  /\ hasTodo' = IF CanReuseLease /\ Mut # "dropTodoOnUntaggedOverlap" THEN hasTodo ELSE FALSE
  /\ timerArmed' = FALSE
  /\ UNCHANGED pinnedMachine

EndCall ==
  /\ leaseState = "active"
  /\ activeCalls > 0
  /\ IF activeCalls > 1
       THEN /\ activeCalls' = activeCalls - 1
            /\ leaseState' = "active"
            /\ timerArmed' = FALSE
       ELSE /\ activeCalls' = 0
            /\ leaseState' = "idle_grace"
            /\ timerArmed' = TRUE
  /\ UNCHANGED <<pinnedMachine, leaseMachine, hasTitle, hasTodo>>

IdleTimerExpire ==
  /\ leaseState = "idle_grace"
  /\ timerArmed = TRUE
  /\ activeCalls = 0
  /\ leaseState' = "settled"
  /\ timerArmed' = IF Mut = "keepTimerOnSettle" THEN TRUE ELSE FALSE
  /\ UNCHANGED <<pinnedMachine, leaseMachine, activeCalls, hasTitle, hasTodo>>

RepinMachine ==
  \E nextMachine \in (Machines \ {pinnedMachine}) :
    /\ pinnedMachine' = nextMachine
    /\ IF Mut = "keepLeaseOnRepin"
         THEN UNCHANGED <<leaseState, leaseMachine, activeCalls, hasTitle, hasTodo, timerArmed>>
         ELSE /\ leaseState' = "none"
              /\ leaseMachine' = "none"
              /\ activeCalls' = 0
              /\ hasTitle' = FALSE
              /\ hasTodo' = FALSE
              /\ timerArmed' = FALSE

Next ==
  \/ BeginTagged
  \/ BeginUntagged
  \/ EndCall
  \/ IdleTimerExpire
  \/ RepinMachine

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pinnedMachine \in Machines
  /\ leaseState \in LeaseStates
  /\ leaseMachine \in LeaseMachines
  /\ activeCalls \in 0..MaxActiveCalls
  /\ hasTitle \in BOOLEAN
  /\ hasTodo \in BOOLEAN
  /\ timerArmed \in BOOLEAN

ActiveOverlapNeverDropsTodoOrTitle ==
  /\ (leaseState \in {"active", "idle_grace"} => (hasTitle <=> hasTodo))
  /\ ((activeCalls = 2 /\ hasTitle) => hasTodo)

SettledStateHasNoTimer ==
  (leaseState \in {"none", "settled"}) => (~timerArmed /\ activeCalls = 0)

RepinEvictsOldMachineLease ==
  /\ ((leaseState # "none") => (leaseMachine = pinnedMachine))
  /\ (timerArmed => (leaseMachine = pinnedMachine /\ leaseState = "idle_grace"))
====
