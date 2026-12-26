---------------- MODULE CoordinatorContextCarry ----------------
EXTENDS Naturals

CONSTANTS Mut

MaxTurns == 4

VARIABLES
  turns,      \* turns the conversation has had
  knows,      \* turns the current session has seen
  oldKnows,   \* turns the session replaced by the last compaction had seen
  owed,       \* the current session still has to be told the earlier turns
  open,       \* the session is open in this process
  missed      \* a turn ran on a session that did not know the earlier turns

vars == <<turns, knows, oldKnows, owed, open, missed>>

TypeOK ==
  /\ turns \in 0..MaxTurns
  /\ knows \in 0..MaxTurns
  /\ oldKnows \in 0..MaxTurns
  /\ owed \in BOOLEAN
  /\ open \in BOOLEAN
  /\ missed \in BOOLEAN

Init ==
  /\ turns = 0
  /\ knows = 0
  /\ oldKnows = 0
  /\ owed = FALSE
  /\ open = TRUE
  /\ missed = FALSE

Turn ==
  /\ open
  /\ turns < MaxTurns
  /\ missed' = (~owed /\ knows # turns)
  /\ turns' = turns + 1
  /\ knows' = turns + 1
  /\ owed' = FALSE
  /\ UNCHANGED <<oldKnows, open>>

Compact ==
  /\ open
  /\ turns > 0
  /\ oldKnows' = knows
  /\ knows' = 0
  /\ owed' = TRUE
  /\ UNCHANGED <<turns, open, missed>>

Close ==
  /\ open
  /\ open' = FALSE
  /\ owed' = IF Mut = "owedInMemoryOnly" THEN FALSE ELSE owed
  /\ UNCHANGED <<turns, knows, oldKnows, missed>>

Reopen ==
  /\ ~open
  /\ open' = TRUE
  /\ knows' = IF Mut = "reopenReplacedSession" THEN oldKnows ELSE knows
  /\ UNCHANGED <<turns, oldKnows, owed, missed>>

Next == Turn \/ Compact \/ Close \/ Reopen

Spec == Init /\ [][Next]_vars

NoTurnMissesTheConversation == ~missed

=====================================================================
