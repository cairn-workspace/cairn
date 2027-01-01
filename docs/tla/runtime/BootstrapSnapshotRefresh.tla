---- MODULE BootstrapSnapshotRefresh ----
\* Client bootstrap refresh over an entity tag: the client keeps one snapshot and the
\* tag that names it, sends the tag on every refresh, applies a payload answer, and
\* does nothing on 304. One request is in flight at a time.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "storeTagOn304"  stores the tag a 304 was answered for, even when the client
\*                    has since moved to a newer snapshot
\*
\* MaxPending > 1 in a .cfg models a client without the single-flight gate.

EXTENDS Naturals, FiniteSets

CONSTANT Mut, MaxVer, MaxPending

VARIABLES serverVer, clientVer, clientTag, pending, staleApplied, wrongUnchanged

vars == <<serverVer, clientVer, clientTag, pending, staleApplied, wrongUnchanged>>

Tags == 0..MaxVer

Init ==
  /\ serverVer = 1
  /\ clientVer = 0
  /\ clientTag = 0
  /\ pending = {}
  /\ staleApplied = FALSE
  /\ wrongUnchanged = FALSE

ServerChange ==
  /\ serverVer < MaxVer
  /\ serverVer' = serverVer + 1
  /\ UNCHANGED <<clientVer, clientTag, pending, staleApplied, wrongUnchanged>>

SendRefresh ==
  /\ Cardinality(pending) < MaxPending
  /\ pending' = pending \cup {[tag |-> clientTag, floor |-> serverVer]}
  /\ UNCHANGED <<serverVer, clientVer, clientTag, staleApplied, wrongUnchanged>>

AnswerPayload(r, v) ==
  /\ r \in pending
  /\ v \in r.floor..serverVer
  /\ r.tag # v
  /\ pending' = pending \ {r}
  /\ clientVer' = IF Mut = "advanceClientAhead" /\ serverVer < MaxVer THEN serverVer + 1 ELSE v
  /\ clientTag' = IF Mut = "advanceClientAhead" /\ serverVer < MaxVer THEN serverVer + 1 ELSE v
  /\ staleApplied' = (staleApplied \/ v < clientVer)
  /\ UNCHANGED <<serverVer, wrongUnchanged>>

AnswerUnchanged(r, v) ==
  /\ r \in pending
  /\ v \in r.floor..serverVer
  /\ r.tag = v
  /\ pending' = pending \ {r}
  /\ IF Mut = "storeTagOn304"
       THEN /\ clientTag' = v
            /\ wrongUnchanged' = (wrongUnchanged \/ v # clientVer)
       ELSE IF Mut = "acceptStale304"
            THEN /\ UNCHANGED clientTag
                 /\ wrongUnchanged' = (wrongUnchanged \/ v # clientVer)
            ELSE UNCHANGED <<clientTag, wrongUnchanged>>
  /\ UNCHANGED <<serverVer, clientVer, staleApplied>>

Next ==
  \/ ServerChange
  \/ SendRefresh
  \/ \E r \in pending, v \in 1..serverVer : AnswerPayload(r, v)
  \/ \E r \in pending, v \in 1..serverVer : AnswerUnchanged(r, v)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ serverVer \in 1..MaxVer
  /\ clientVer \in 0..MaxVer
  /\ clientTag \in Tags
  /\ pending \subseteq [tag: Tags, floor: 1..MaxVer]
  /\ staleApplied \in BOOLEAN
  /\ wrongUnchanged \in BOOLEAN

TagNamesHeldSnapshot == clientTag = clientVer

ClientNeverAhead == clientVer <= serverVer

NoStaleSnapshot == ~staleApplied

NoWrongUnchanged == ~wrongUnchanged
====
