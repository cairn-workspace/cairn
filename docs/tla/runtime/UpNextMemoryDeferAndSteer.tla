---- MODULE UpNextMemoryDeferAndSteer ----
EXTENDS Naturals
(*
  Models Coordinator dispatch_task memory-low auto-defer to Up next,
  concurrent unstarted Up next updates (dispatch_task start:false / steer_task),
  manual start, and concurrent heartbeat recovery resume with optimistic CAS.

  Mut negative controls:
  - Mut = "skipCas" drops the optimistic version/phase CAS check on heartbeat resume,
    allowing concurrent heartbeats or manual start to double-start a todo
    (breaks SingleWorkerPerTodo).
  - Mut = "keepDeferredOnStart" fails to clear deferredStart when starting a todo
    (breaks StartedTodoClearsDeferred).
  - Mut = "appendStartsWorker" erroneously starts a Worker during an Up next append
    (breaks UpNextAppendNeverStartsWorker).
  - Mut = "startWithStaleContent" starts a deferred todo from a pre-append prompt snapshot
    instead of re-reading the latest Up next appends (breaks StartedCarriesLatestAppends).
*)
CONSTANT Mut

Todos == {"t1", "t2"}
Heartbeats == {"h1", "h2"}
MaxAppends == 2

VARIABLES
  memLow,
  phase,
  deferred,
  ver,
  workerCount,
  contentVer,
  startedContent,
  hbPendingTodo,
  hbReadVer

vars == <<memLow, phase, deferred, ver, workerCount, contentVer, startedContent, hbPendingTodo, hbReadVer>>

Init ==
  /\ memLow = TRUE
  /\ phase = [t \in Todos |-> "none"]
  /\ deferred = [t \in Todos |-> FALSE]
  /\ ver = [t \in Todos |-> 0]
  /\ workerCount = [t \in Todos |-> 0]
  /\ contentVer = [t \in Todos |-> 0]
  /\ startedContent = [t \in Todos |-> 0]
  /\ hbPendingTodo = [h \in Heartbeats |-> "none"]
  /\ hbReadVer = [h \in Heartbeats |-> 0]

DispatchMemoryLow(t) ==
  /\ memLow = TRUE
  /\ phase[t] \in {"none", "todo"}
  /\ contentVer[t] < MaxAppends
  /\ phase' = [phase EXCEPT ![t] = "todo"]
  /\ deferred' = [deferred EXCEPT ![t] = TRUE]
  /\ ver' = [ver EXCEPT ![t] = @ + 1]
  /\ contentVer' = [contentVer EXCEPT ![t] = @ + 1]
  /\ UNCHANGED <<memLow, workerCount, startedContent, hbPendingTodo, hbReadVer>>

AppendUpNext(t) ==
  /\ phase[t] = "todo"
  /\ contentVer[t] < MaxAppends
  /\ ver' = [ver EXCEPT ![t] = @ + 1]
  /\ contentVer' = [contentVer EXCEPT ![t] = @ + 1]
  /\ IF Mut = "appendStartsWorker"
     THEN workerCount' = [workerCount EXCEPT ![t] = @ + 1]
     ELSE UNCHANGED workerCount
  /\ UNCHANGED <<memLow, phase, deferred, startedContent, hbPendingTodo, hbReadVer>>

MemoryRecover ==
  /\ memLow = TRUE
  /\ memLow' = FALSE
  /\ UNCHANGED <<phase, deferred, ver, workerCount, contentVer, startedContent, hbPendingTodo, hbReadVer>>

MemoryDip ==
  /\ memLow = FALSE
  /\ memLow' = TRUE
  /\ UNCHANGED <<phase, deferred, ver, workerCount, contentVer, startedContent, hbPendingTodo, hbReadVer>>

ManualStart(t) ==
  /\ memLow = FALSE
  /\ phase[t] = "todo"
  /\ phase' = [phase EXCEPT ![t] = "building"]
  /\ deferred' = IF Mut = "keepDeferredOnStart"
                 THEN deferred
                 ELSE [deferred EXCEPT ![t] = FALSE]
  /\ ver' = [ver EXCEPT ![t] = @ + 1]
  /\ workerCount' = [workerCount EXCEPT ![t] = @ + 1]
  /\ startedContent' = [startedContent EXCEPT ![t] =
       IF Mut = "startWithStaleContent" /\ contentVer[t] > 1
       THEN contentVer[t] - 1
       ELSE contentVer[t]]
  /\ UNCHANGED <<memLow, contentVer, hbPendingTodo, hbReadVer>>

HeartbeatRead(h, t) ==
  /\ memLow = FALSE
  /\ hbPendingTodo[h] = "none"
  /\ phase[t] = "todo"
  /\ deferred[t] = TRUE
  /\ hbPendingTodo' = [hbPendingTodo EXCEPT ![h] = t]
  /\ hbReadVer' = [hbReadVer EXCEPT ![h] = ver[t]]
  /\ UNCHANGED <<memLow, phase, deferred, ver, workerCount, contentVer, startedContent>>

HeartbeatCasStart(h) ==
  /\ hbPendingTodo[h] \in Todos
  /\ LET t == hbPendingTodo[h] IN
     /\ hbPendingTodo' = [hbPendingTodo EXCEPT ![h] = "none"]
     /\ hbReadVer' = [hbReadVer EXCEPT ![h] = 0]
     /\ IF memLow = TRUE
        THEN UNCHANGED <<phase, deferred, ver, workerCount, startedContent>>
        ELSE IF Mut = "skipCas" \/ (phase[t] = "todo" /\ ver[t] = hbReadVer[h])
             THEN /\ phase' = [phase EXCEPT ![t] = "building"]
                  /\ deferred' = IF Mut = "keepDeferredOnStart"
                                 THEN deferred
                                 ELSE [deferred EXCEPT ![t] = FALSE]
                  /\ ver' = [ver EXCEPT ![t] = @ + 1]
                  /\ workerCount' = [workerCount EXCEPT ![t] = @ + 1]
                  /\ startedContent' = [startedContent EXCEPT ![t] =
                       IF Mut = "startWithStaleContent" /\ contentVer[t] > 1
                       THEN contentVer[t] - 1
                       ELSE contentVer[t]]
             ELSE UNCHANGED <<phase, deferred, ver, workerCount, startedContent>>
  /\ UNCHANGED <<memLow, contentVer>>

Next ==
  \/ \E t \in Todos : DispatchMemoryLow(t) \/ AppendUpNext(t) \/ ManualStart(t)
  \/ MemoryRecover
  \/ MemoryDip
  \/ \E h \in Heartbeats, t \in Todos : HeartbeatRead(h, t)
  \/ \E h \in Heartbeats : HeartbeatCasStart(h)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ memLow \in BOOLEAN
  /\ phase \in [Todos -> {"none", "todo", "building"}]
  /\ deferred \in [Todos -> BOOLEAN]
  /\ ver \in [Todos -> 0..10]
  /\ workerCount \in [Todos -> 0..3]
  /\ contentVer \in [Todos -> 0..MaxAppends]
  /\ startedContent \in [Todos -> 0..MaxAppends]
  /\ hbPendingTodo \in [Heartbeats -> Todos \cup {"none"}]
  /\ hbReadVer \in [Heartbeats -> 0..10]

SingleWorkerPerTodo ==
  \A t \in Todos : workerCount[t] <= 1

StartedTodoClearsDeferred ==
  \A t \in Todos : phase[t] = "building" => ~deferred[t]

UpNextAppendNeverStartsWorker ==
  \A t \in Todos : phase[t] = "todo" => workerCount[t] = 0

StartedCarriesLatestAppends ==
  \A t \in Todos : phase[t] = "building" => startedContent[t] = contentVer[t]
====
