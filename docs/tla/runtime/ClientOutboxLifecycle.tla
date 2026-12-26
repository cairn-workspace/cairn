---- MODULE ClientOutboxLifecycle ----
\* Client outbox lifecycle for apps/nsh (Issue #7223):
\*   1) Blank-conversation chat messages (m1, m2) rebinding after startConversation
\*   2) Artifact note rollback when a queued offline message is withdrawn
\*   3) Todo rename mutation coalescing across sending, 502 retry, and new enqueue
\*
\* Mut selects the fixed implementation ("none") or a negative control:
\*   "noRebind"              skips rebinding m2 after m1 calls startConversation
\*   "noNoteRollback"        leaves note1 marked sent after m1 is withdrawn
\*   "coalesceFirstPending"  updates the first pending rename instead of the last

EXTENDS Naturals, Sequences

CONSTANT Mut

VARIABLES
  m1State, m2State, m1Bound, m2Bound, note1Left, startCalls,
  localTitle, serverTitle, nextRen, mutQ

vars == <<
  m1State, m2State, m1Bound, m2Bound, note1Left, startCalls,
  localTitle, serverTitle, nextRen, mutQ
>>

MsgStates == {"init", "offline", "sending", "sent", "withdrawn"}

Init ==
  /\ m1State = "init"
  /\ m2State = "init"
  /\ m1Bound = FALSE
  /\ m2Bound = FALSE
  /\ note1Left = FALSE
  /\ startCalls = 0
  /\ localTitle = 0
  /\ serverTitle = 0
  /\ nextRen = 0
  /\ mutQ = <<>>

EnqueueM1 ==
  /\ m1State = "init"
  /\ m1State' = "offline"
  /\ note1Left' = TRUE
  /\ UNCHANGED <<m2State, m1Bound, m2Bound, startCalls, localTitle, serverTitle, nextRen, mutQ>>

EnqueueM2 ==
  /\ m1State # "init"
  /\ m2State = "init"
  /\ m2State' = "offline"
  /\ m2Bound' = m1Bound
  /\ UNCHANGED <<m1State, m1Bound, note1Left, startCalls, localTitle, serverTitle, nextRen, mutQ>>

WithdrawM1 ==
  /\ m1State = "offline"
  /\ m1State' = "withdrawn"
  /\ note1Left' = IF Mut = "noNoteRollback" THEN note1Left ELSE FALSE
  /\ UNCHANGED <<m2State, m1Bound, m2Bound, startCalls, localTitle, serverTitle, nextRen, mutQ>>

StartM1 ==
  /\ m1State = "offline"
  /\ m1State' = "sending"
  /\ UNCHANGED <<m2State, m1Bound, m2Bound, note1Left, startCalls, localTitle, serverTitle, nextRen, mutQ>>

FinishM1 ==
  /\ m1State = "sending"
  /\ m1State' = "sent"
  /\ m1Bound' = TRUE
  /\ startCalls' = IF m1Bound THEN startCalls ELSE startCalls + 1
  /\ m2Bound' = IF Mut = "noRebind" \/ m1Bound THEN m2Bound ELSE TRUE
  /\ UNCHANGED <<m2State, note1Left, localTitle, serverTitle, nextRen, mutQ>>

FinishM2 ==
  /\ m1State \in {"sent", "withdrawn"}
  /\ m2State = "offline"
  /\ m2State' = "sent"
  /\ startCalls' = IF m2Bound THEN startCalls ELSE startCalls + 1
  /\ m2Bound' = TRUE
  /\ UNCHANGED <<m1State, m1Bound, note1Left, localTitle, serverTitle, nextRen, mutQ>>

FirstPending(q) ==
  IF Len(q) >= 1 /\ q[1].st = "pending" THEN 1
  ELSE IF Len(q) >= 2 /\ q[2].st = "pending" THEN 2
  ELSE 0

LastPending(q) ==
  IF Len(q) >= 2 /\ q[2].st = "pending" THEN 2
  ELSE IF Len(q) >= 1 /\ q[1].st = "pending" THEN 1
  ELSE 0

EnqueueRename ==
  /\ nextRen < 3
  /\ LET v == nextRen + 1
         idx == IF Mut = "coalesceFirstPending" THEN FirstPending(mutQ) ELSE LastPending(mutQ)
     IN /\ nextRen' = v
        /\ localTitle' = v
        /\ mutQ' = IF idx > 0
                     THEN [mutQ EXCEPT ![idx] = [val |-> v, st |-> "pending"]]
                     ELSE Append(mutQ, [val |-> v, st |-> "pending"])
  /\ UNCHANGED <<m1State, m2State, m1Bound, m2Bound, note1Left, startCalls, serverTitle>>

StartMut ==
  /\ Len(mutQ) > 0
  /\ mutQ[1].st = "pending"
  /\ mutQ' = [mutQ EXCEPT ![1].st = "sending"]
  /\ UNCHANGED <<m1State, m2State, m1Bound, m2Bound, note1Left, startCalls, localTitle, serverTitle, nextRen>>

MutFail502 ==
  /\ Len(mutQ) > 0
  /\ mutQ[1].st = "sending"
  /\ mutQ' = [mutQ EXCEPT ![1].st = "pending"]
  /\ UNCHANGED <<m1State, m2State, m1Bound, m2Bound, note1Left, startCalls, localTitle, serverTitle, nextRen>>

MutOk ==
  /\ Len(mutQ) > 0
  /\ mutQ[1].st = "sending"
  /\ serverTitle' = mutQ[1].val
  /\ mutQ' = Tail(mutQ)
  /\ UNCHANGED <<m1State, m2State, m1Bound, m2Bound, note1Left, startCalls, localTitle, nextRen>>

Done ==
  /\ m1State \in {"sent", "withdrawn"}
  /\ m2State = "sent"
  /\ nextRen = 3
  /\ Len(mutQ) = 0
  /\ UNCHANGED vars

Next ==
  \/ EnqueueM1 \/ EnqueueM2 \/ WithdrawM1 \/ StartM1 \/ FinishM1 \/ FinishM2
  \/ EnqueueRename \/ StartMut \/ MutFail502 \/ MutOk
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ m1State \in MsgStates
  /\ m2State \in MsgStates
  /\ m1Bound \in BOOLEAN
  /\ m2Bound \in BOOLEAN
  /\ note1Left \in BOOLEAN
  /\ startCalls \in 0..2
  /\ localTitle \in 0..3
  /\ serverTitle \in 0..3
  /\ nextRen \in 0..3
  /\ Len(mutQ) <= 2

SingleConversationCreated == startCalls <= 1

NoGhostSentNote == note1Left => m1State \in {"offline", "sending", "sent"}

RenameConvergesWhenDrained == (Len(mutQ) = 0) => (serverTitle = localTitle)
====
