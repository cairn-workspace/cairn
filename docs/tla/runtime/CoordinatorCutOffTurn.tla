---- MODULE CoordinatorCutOffTurn ----
\* A Coordinator turn that is cut off after it started working, and the two ways it goes on:
\* the next account continues it, or the owner presses Retry, also after newer messages ran.
\*   apps/server/src/runtime/coordinator/cut-off-turn.ts
\*   apps/server/src/runtime/coordinator/oar-coordinator-supervisor/turn-execution.ts
\*   apps/server/src/runtime/coordinator/retry.ts
\*   apps/nsh/src/features/conversation/ConversationSurface.tsx
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "dropAfterSwitch"  the account switches but the turn is not continued
\*   "hideAfterNewer"   a newer finished message takes Retry away
\*   "blindReplay"      the work starts over without the list of finished steps
\*
\* The model treats "told which steps are done" as "does not run them again". The server can only
\* tell the agent: after a switch with the list of steps, after a late Retry with a note.

EXTENDS Naturals

CONSTANTS Mut, Steps, MaxNewer

VARIABLES turn, done, ran, spare, newer

vars == <<turn, done, ran, spare, newer>>

Init ==
  /\ turn = "running"
  /\ done = 0
  /\ ran = [s \in 1..Steps |-> 0]
  /\ spare = TRUE
  /\ newer = 0

\* The next step to run. A blind replay starts over from the first one.
Work ==
  /\ turn = "running"
  /\ done < Steps
  /\ done' = done + 1
  /\ ran' = [ran EXCEPT ![done + 1] = @ + 1]
  /\ UNCHANGED <<turn, spare, newer>>

Finish ==
  /\ turn = "running"
  /\ done = Steps
  /\ turn' = "finished"
  /\ UNCHANGED <<done, ran, spare, newer>>

Resume == done' = IF Mut = "blindReplay" THEN 0 ELSE done

QuotaOut ==
  /\ turn = "running"
  /\ done < Steps
  /\ IF spare
       THEN /\ spare' = FALSE
            /\ turn' = IF Mut = "dropAfterSwitch" THEN "dropped" ELSE "running"
            /\ Resume
       ELSE /\ turn' = "failed"
            /\ UNCHANGED <<done, spare>>
  /\ UNCHANGED <<ran, newer>>

CutOff ==
  /\ turn = "running"
  /\ turn' = "failed"
  /\ UNCHANGED <<done, ran, spare, newer>>

NewerMessage ==
  /\ turn = "failed"
  /\ newer < MaxNewer
  /\ newer' = newer + 1
  /\ UNCHANGED <<turn, done, ran, spare>>

CanRetry == turn = "failed" /\ (newer = 0 \/ Mut /= "hideAfterNewer")

Retry ==
  /\ CanRetry
  /\ turn' = "running"
  /\ Resume
  /\ UNCHANGED <<ran, spare, newer>>

Next == Work \/ Finish \/ QuotaOut \/ CutOff \/ NewerMessage \/ Retry

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ turn \in {"running", "failed", "dropped", "finished"}
  /\ done \in 0..Steps
  /\ newer \in 0..MaxNewer

SwitchNeverDropsTheTurn == turn /= "dropped"

FailedTurnStaysRetryable == turn = "failed" => CanRetry

StepRunsAtMostOnce == \A s \in 1..Steps : ran[s] <= 1

====
