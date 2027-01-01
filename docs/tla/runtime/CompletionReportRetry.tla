---- MODULE CompletionReportRetry ----
EXTENDS Naturals

\* A runner reports that its session completed. The server first closes the session, then tells the
\* coordinator. It may die between the two. The runner repeats a report until it is answered, and
\* stops caring once it is. A sweep looks for completions nobody was told about. The task itself
\* stays open until the coordinator is done with it, which is some time after it was told.
\*
\* Mut selects "none" or a negative control:
\*   - "refuseRepeat": the repeated report is refused because the session is closed, and the runner
\*     takes that for delivered; breaks AnsweredMeansTold
\*   - "openMeansUntold": a task that is still open counts as one nobody was told about; breaks
\*     ToldAtMostOnce
\*   - "checkEarly": the sweep looks whether the coordinator was told before it reads the session,
\*     and not again when it tells; breaks ToldAtMostOnce

CONSTANTS Mut, MaxCrashes

VARIABLES up, session, task, told, handling, sweeping, answered, crashes
vars == <<up, session, task, told, handling, sweeping, answered, crashes>>

TypeOK ==
  /\ up \in BOOLEAN
  /\ session \in {"active", "completed"}
  /\ task \in {"building", "settled"}
  /\ told \in 0..2
  /\ handling \in BOOLEAN
  /\ sweeping \in BOOLEAN
  /\ answered \in BOOLEAN
  /\ crashes \in 0..MaxCrashes

Init ==
  /\ up = TRUE /\ session = "active" /\ task = "building" /\ told = 0
  /\ handling = FALSE /\ sweeping = FALSE /\ answered = FALSE /\ crashes = 0

Untold == IF Mut = "openMeansUntold" THEN task = "building" ELSE told = 0

Report ==
  /\ up /\ ~handling /\ ~answered
  /\ IF session = "completed" /\ Mut = "refuseRepeat"
     THEN /\ answered' = TRUE
          /\ UNCHANGED <<session, handling>>
     ELSE /\ session' = "completed"
          /\ handling' = TRUE
          /\ UNCHANGED answered
  /\ UNCHANGED <<up, task, told, sweeping, crashes>>

\* The look and the notice are one step: nothing else runs between them.
TellOnce(check) ==
  told' = IF check /\ told < 2 THEN told + 1 ELSE told

Settle ==
  /\ up /\ handling
  /\ TellOnce(Untold)
  /\ handling' = FALSE
  /\ answered' \in BOOLEAN \* the answer itself may be lost
  /\ UNCHANGED <<up, session, task, sweeping, crashes>>

SweepStart ==
  /\ up /\ ~sweeping
  /\ session = "completed" /\ task = "building"
  /\ Mut = "checkEarly" => told = 0
  /\ sweeping' = TRUE
  /\ UNCHANGED <<up, session, task, told, handling, answered, crashes>>

SweepTell ==
  /\ up /\ sweeping
  /\ TellOnce(Mut = "checkEarly" \/ Untold)
  /\ sweeping' = FALSE
  /\ UNCHANGED <<up, session, task, handling, answered, crashes>>

CoordinatorCloses ==
  /\ up /\ told >= 1 /\ task = "building"
  /\ task' = "settled"
  /\ UNCHANGED <<up, session, told, handling, sweeping, answered, crashes>>

Crash ==
  /\ up /\ crashes < MaxCrashes
  /\ up' = FALSE /\ handling' = FALSE /\ sweeping' = FALSE /\ crashes' = crashes + 1
  /\ UNCHANGED <<session, task, told, answered>>

Restart == /\ ~up /\ up' = TRUE
           /\ UNCHANGED <<session, task, told, handling, sweeping, answered, crashes>>

Next == Report \/ Settle \/ SweepStart \/ SweepTell \/ CoordinatorCloses \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars

AnsweredMeansTold == answered => told >= 1
ToldAtMostOnce == told <= 1

====
