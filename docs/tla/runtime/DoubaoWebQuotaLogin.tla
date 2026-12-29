---- MODULE DoubaoWebQuotaLogin ----
EXTENDS Naturals
\* Formal lifecycle and isolation model for Doubao web_quota QR login (Issue #8090):
\*   packages/oar-runtime/src/doubao-usage.ts
\*   apps/daemon/src/runtime/oar/runner-accounts/doubao-web-quota-login.ts
\*   apps/daemon/src/runtime/oar/runner-accounts.ts
\*
\* Models two sibling Doubao accounts (a1, a2) sharing one runner daemon, with
\* concurrent login requests, atomic web-session.json writes, and cancellation.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "dualActive"         second login starts without cancelling prior active login
\*   "completeBeforeSave" completed event is emitted before session file is persisted
\*   "corruptOnCancel"    cancelled/failed login wipes an existing valid session
\*   "sharedPath"         sibling accounts write to the same web-session.json path

CONSTANTS Mut

Accounts == {"a1", "a2"}
SessionValues == {"none", "old", "new"}
EventStates == {"idle", "starting", "scan", "completed", "cancelled", "failed"}

VARIABLES
  activeCount,
  activeTarget,
  eventState,
  sessionFile,
  priorValid,
  writtenPath

vars == <<activeCount, activeTarget, eventState, sessionFile, priorValid, writtenPath>>

Init ==
  /\ activeCount = 0
  /\ activeTarget = "none"
  /\ eventState = "idle"
  /\ sessionFile = [a \in Accounts |-> IF a = "a1" THEN "old" ELSE "none"]
  /\ priorValid = [a \in Accounts |-> a = "a1"]
  /\ writtenPath = [a \in Accounts |-> IF a = "a1" THEN "a1/web-session.json" ELSE "none"]

StartLogin(a) ==
  /\ a \in Accounts
  /\ IF activeCount = 0 THEN
       /\ activeCount' = 1
       /\ activeTarget' = a
       /\ eventState' = "starting"
       /\ UNCHANGED <<sessionFile, priorValid, writtenPath>>
     ELSE IF Mut = "dualActive" THEN
       /\ activeCount' = activeCount + 1
       /\ activeTarget' = a
       /\ eventState' = "starting"
       /\ UNCHANGED <<sessionFile, priorValid, writtenPath>>
     ELSE
       /\ activeCount' = 1
       /\ activeTarget' = a
       /\ eventState' = "starting"
       /\ UNCHANGED <<sessionFile, priorValid, writtenPath>>

EmitScan ==
  /\ activeCount > 0
  /\ eventState = "starting"
  /\ eventState' = "scan"
  /\ UNCHANGED <<activeCount, activeTarget, sessionFile, priorValid, writtenPath>>

ConfirmAndComplete ==
  /\ activeCount > 0
  /\ activeTarget \in Accounts
  /\ eventState = "scan"
  /\ LET target == activeTarget
         dest == IF Mut = "sharedPath" THEN "shared/web-session.json" ELSE IF target = "a1" THEN "a1/web-session.json" ELSE "a2/web-session.json"
     IN
     IF Mut = "completeBeforeSave" THEN
       /\ activeCount' = 0
       /\ activeTarget' = "none"
       /\ eventState' = "completed"
       /\ UNCHANGED <<sessionFile, priorValid, writtenPath>>
     ELSE IF Mut = "sharedPath" THEN
       /\ activeCount' = 0
       /\ activeTarget' = "none"
       /\ eventState' = "completed"
       /\ sessionFile' = [x \in Accounts |-> "new"]
       /\ writtenPath' = [writtenPath EXCEPT ![target] = dest]
       /\ UNCHANGED priorValid
     ELSE
       /\ activeCount' = 0
       /\ activeTarget' = "none"
       /\ eventState' = "completed"
       /\ sessionFile' = [sessionFile EXCEPT ![target] = "new"]
       /\ writtenPath' = [writtenPath EXCEPT ![target] = dest]
       /\ UNCHANGED priorValid

CancelOrFail(outcome) ==
  /\ outcome \in {"cancelled", "failed"}
  /\ activeCount > 0
  /\ activeTarget \in Accounts
  /\ eventState \in {"starting", "scan"}
  /\ LET target == activeTarget IN
     /\ activeCount' = 0
     /\ activeTarget' = "none"
     /\ eventState' = outcome
     /\ IF Mut = "corruptOnCancel" THEN
          /\ sessionFile' = [sessionFile EXCEPT ![target] = "none"]
          /\ UNCHANGED <<priorValid, writtenPath>>
        ELSE
          /\ UNCHANGED <<sessionFile, priorValid, writtenPath>>

Next ==
  \/ \E a \in Accounts : StartLogin(a)
  \/ EmitScan
  \/ ConfirmAndComplete
  \/ CancelOrFail("cancelled")
  \/ CancelOrFail("failed")

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ activeCount \in 0..2
  /\ activeTarget \in (Accounts \cup {"none"})
  /\ eventState \in EventStates
  /\ sessionFile \in [Accounts -> SessionValues]
  /\ priorValid \in [Accounts -> BOOLEAN]

SingleActiveSession == activeCount <= 1

CookiePersistedBeforeCompleted ==
  eventState = "completed" => \E a \in Accounts : sessionFile[a] = "new"

CancelPreservesPriorSession ==
  \A a \in Accounts : priorValid[a] => sessionFile[a] # "none"

SiblingSessionPathsIsolated ==
  (writtenPath["a1"] # "none" /\ writtenPath["a2"] # "none") =>
    writtenPath["a1"] # writtenPath["a2"]
====
