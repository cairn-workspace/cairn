---------------- MODULE CoordinatorInterruptCoalesce ----------------
EXTENDS Naturals, FiniteSets

CONSTANTS Mut

Messages == {"m1", "m2"}

VARIABLES
  msgState,
  msgOrder,
  turnState,
  turnMsgs,
  nextOrder,
  partialOrder,
  interruptUserOrder,
  replyCount,
  bothPendingBeforeClaim,
  coalescedPreOutput,
  deliveredMsgs,
  maxReplyCoverage

vars == <<
  msgState,
  msgOrder,
  turnState,
  turnMsgs,
  nextOrder,
  partialOrder,
  interruptUserOrder,
  replyCount,
  bothPendingBeforeClaim,
  coalescedPreOutput,
  deliveredMsgs,
  maxReplyCoverage
>>

TypeOK ==
  /\ msgState \in [Messages -> {"unsent", "pending", "in_turn", "answered"}]
  /\ msgOrder \in [Messages -> 0..10]
  /\ turnState \in {"idle", "thinking", "streaming"}
  /\ turnMsgs \subseteq Messages
  /\ nextOrder \in 1..10
  /\ partialOrder \in 0..10
  /\ interruptUserOrder \in 0..10
  /\ replyCount \in 0..4
  /\ bothPendingBeforeClaim \in BOOLEAN
  /\ coalescedPreOutput \in BOOLEAN
  /\ deliveredMsgs \subseteq Messages
  /\ maxReplyCoverage \in 0..2

Init ==
  /\ msgState = [m \in Messages |-> "unsent"]
  /\ msgOrder = [m \in Messages |-> 0]
  /\ turnState = "idle"
  /\ turnMsgs = {}
  /\ nextOrder = 1
  /\ partialOrder = 0
  /\ interruptUserOrder = 0
  /\ replyCount = 0
  /\ bothPendingBeforeClaim = FALSE
  /\ coalescedPreOutput = FALSE
  /\ deliveredMsgs = {}
  /\ maxReplyCoverage = 0

PendingSet(st) == {m \in Messages : st[m] = "pending"}

UserSend(m) ==
  /\ msgState[m] = "unsent"
  /\ nextOrder < 9
  /\ LET nextSt == [msgState EXCEPT ![m] = "pending"]
     IN /\ msgState' = nextSt
        /\ msgOrder' = [msgOrder EXCEPT ![m] = nextOrder]
        /\ nextOrder' = nextOrder + 1
        /\ bothPendingBeforeClaim' = (bothPendingBeforeClaim \/ (turnState = "idle" /\ PendingSet(nextSt) = Messages))
        /\ UNCHANGED <<turnState, turnMsgs, partialOrder, interruptUserOrder,
                       replyCount, coalescedPreOutput, deliveredMsgs, maxReplyCoverage>>

ClaimPendingBatch ==
  /\ turnState = "idle"
  /\ PendingSet(msgState) # {}
  /\ LET batch == IF Mut = "noClaimCoalesce"
                  THEN {CHOOSE x \in PendingSet(msgState) : TRUE}
                  ELSE PendingSet(msgState)
     IN /\ turnState' = "thinking"
        /\ turnMsgs' = batch
        /\ msgState' = [x \in Messages |-> IF x \in batch THEN "in_turn" ELSE msgState[x]]
        /\ deliveredMsgs' = deliveredMsgs \cup batch
        /\ UNCHANGED <<msgOrder, nextOrder, partialOrder, interruptUserOrder,
                       replyCount, bothPendingBeforeClaim, coalescedPreOutput, maxReplyCoverage>>

EmitFirstOutput ==
  /\ turnState = "thinking"
  /\ turnState' = "streaming"
  /\ UNCHANGED <<msgState, msgOrder, turnMsgs, nextOrder, partialOrder,
                 interruptUserOrder, replyCount, bothPendingBeforeClaim, coalescedPreOutput, deliveredMsgs, maxReplyCoverage>>

InterruptPreOutputCoalesce ==
  /\ turnState = "thinking"
  /\ PendingSet(msgState) # {}
  /\ LET pending == PendingSet(msgState)
         merged == turnMsgs \cup pending
     IN /\ turnMsgs' = IF Mut = "dropPendingOnComplete" THEN turnMsgs ELSE merged
        /\ msgState' = [x \in Messages |-> IF x \in pending THEN (IF Mut = "dropPendingOnComplete" THEN "answered" ELSE "in_turn") ELSE msgState[x]]
        /\ deliveredMsgs' = IF Mut = "dropPendingOnComplete" THEN deliveredMsgs ELSE deliveredMsgs \cup pending
        /\ coalescedPreOutput' = (coalescedPreOutput \/ merged = Messages)
        /\ UNCHANGED <<msgOrder, turnState, nextOrder, partialOrder,
                       interruptUserOrder, replyCount, bothPendingBeforeClaim, maxReplyCoverage>>

InterruptMidStreamSeal ==
  /\ turnState = "streaming"
  /\ PendingSet(msgState) # {}
  /\ nextOrder < 9
  /\ LET pending == PendingSet(msgState)
         minPendingOrder == CHOOSE o \in {msgOrder[x] : x \in pending} :
                              \A p \in pending : o <= msgOrder[p]
         bumpedOrder == minPendingOrder + 1
         sealPos == IF Mut = "appendTailOnSeal" THEN nextOrder + 1 ELSE minPendingOrder
     IN /\ partialOrder' = sealPos
        /\ interruptUserOrder' = bumpedOrder
        /\ msgOrder' = [x \in Messages |-> IF x \in pending THEN bumpedOrder ELSE msgOrder[x]]
        /\ nextOrder' = nextOrder + 2
        /\ turnState' = "thinking"
        /\ turnMsgs' = pending
        /\ msgState' = [x \in Messages |->
             IF x \in turnMsgs THEN "answered"
             ELSE IF x \in pending THEN "in_turn"
             ELSE msgState[x]]
        /\ deliveredMsgs' = deliveredMsgs \cup pending
        /\ replyCount' = replyCount + 1
        /\ maxReplyCoverage' = IF Cardinality(turnMsgs) > maxReplyCoverage
                               THEN Cardinality(turnMsgs)
                               ELSE maxReplyCoverage
        /\ UNCHANGED <<bothPendingBeforeClaim, coalescedPreOutput>>

CompleteTurn ==
  /\ turnState \in {"thinking", "streaming"}
  /\ turnState' = "idle"
  /\ msgState' = [x \in Messages |-> IF x \in turnMsgs THEN "answered" ELSE msgState[x]]
  /\ replyCount' = replyCount + 1
  /\ maxReplyCoverage' = IF Cardinality(turnMsgs) > maxReplyCoverage
                         THEN Cardinality(turnMsgs)
                         ELSE maxReplyCoverage
  /\ turnMsgs' = {}
  /\ UNCHANGED <<msgOrder, nextOrder, partialOrder, interruptUserOrder,
                 bothPendingBeforeClaim, coalescedPreOutput, deliveredMsgs>>

Next ==
  \/ \E m \in Messages : UserSend(m)
  \/ ClaimPendingBatch
  \/ EmitFirstOutput
  \/ InterruptPreOutputCoalesce
  \/ InterruptMidStreamSeal
  \/ CompleteTurn
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

NoDroppedUserMessage ==
  (turnState = "idle" /\ PendingSet(msgState) = {})
    => (\A m \in Messages : msgState[m] # "unsent" => m \in deliveredMsgs)

NoDoubleReplyForBackToBackUnanswered ==
  ((bothPendingBeforeClaim \/ coalescedPreOutput) /\ turnState = "idle" /\ \A m \in Messages : msgState[m] = "answered")
    => (replyCount <= 1 /\ maxReplyCoverage = 2)

TranscriptOrderPreserved ==
  (partialOrder > 0 /\ interruptUserOrder > 0) => (partialOrder < interruptUserOrder)

=====================================================================
