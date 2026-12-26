---------------- MODULE CoordinatorSwitchBack ----------------
EXTENDS Naturals

CONSTANTS Mut

Harnesses == {"A", "B"}
MaxTurns == 4
None == 99

VARIABLES
  turns,   \* turns the conversation has had
  cur,     \* harness the conversation runs on
  seen,    \* per harness: turns recorded as seen by its session, None without a usable session
  real,    \* per harness: turns its session has really been told
  owedFrom,\* first turn (0-based) the open session still has to be told, None when nothing
  missed   \* a turn ran on a session that did not know every earlier turn

vars == <<turns, cur, seen, real, owedFrom, missed>>

TypeOK ==
  /\ turns \in 0..MaxTurns
  /\ cur \in Harnesses
  /\ seen \in [Harnesses -> 0..MaxTurns \cup {None}]
  /\ real \in [Harnesses -> 0..MaxTurns]
  /\ owedFrom \in 0..MaxTurns \cup {None}
  /\ missed \in BOOLEAN

Init ==
  /\ turns = 0
  /\ cur = "A"
  /\ seen = [h \in Harnesses |-> IF h = "A" THEN 0 ELSE None]
  /\ real = [h \in Harnesses |-> 0]
  /\ owedFrom = None
  /\ missed = FALSE

Knows == IF owedFrom # None /\ owedFrom <= real[cur] THEN turns ELSE real[cur]

Turn ==
  /\ turns < MaxTurns
  /\ missed' = (missed \/ Knows # turns)
  /\ turns' = turns + 1
  /\ seen' = [seen EXCEPT ![cur] = turns + 1]
  /\ real' = [real EXCEPT ![cur] = turns + 1]
  /\ owedFrom' = None
  /\ UNCHANGED cur

\* A session that was opened but never told what it is owed has seen only what it had before.
Leave ==
  IF owedFrom # None /\ Mut = "leaveCountsUntoldTurns" THEN turns ELSE seen[cur]

Switch(h) ==
  /\ h # cur
  /\ cur' = h
  /\ LET left == [seen EXCEPT ![cur] = Leave] IN
     IF seen[h] = None
     THEN /\ seen' = [left EXCEPT ![h] = 0]
          /\ real' = [real EXCEPT ![h] = 0]
          /\ owedFrom' = 0
     ELSE /\ seen' = left
          /\ UNCHANGED real
          /\ owedFrom' = IF Mut = "returnTellsNothing" THEN None ELSE seen[h]
  /\ UNCHANGED <<turns, missed>>

\* The cache of a session that was left went cold: it is not used again.
Expire(h) ==
  /\ h # cur
  /\ seen[h] # None
  /\ seen' = [seen EXCEPT ![h] = None]
  /\ UNCHANGED <<turns, cur, real, owedFrom, missed>>

Next == Turn \/ \E h \in Harnesses : Switch(h) \/ Expire(h)

Spec == Init /\ [][Next]_vars

NoTurnMissesTheConversation == ~missed

=====================================================================
