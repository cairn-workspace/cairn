---- MODULE TodoDetailOverlay ----
\* A skeleton snapshot carries every unarchived task with its version but no spec.
\* The client fetches one task's detail on demand, caches it with the version it
\* was answered for, and shows it only while that version equals the snapshot's.
\* One detail request per task is in flight at a time.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "applyAnyVersion" shows a cached detail even when its version is not the
\*                   version the snapshot holds
\*   "regressSnapshot" applies a snapshot older than the one already held
\*
\* MaxPending > 1 in a .cfg models a client without the single-flight gate, where
\* two answers can land out of order and push an older detail into the cache.

EXTENDS Naturals, FiniteSets

CONSTANT Mut, MaxVer, MaxPending

VARIABLES serverVer, snapVer, cacheVer, pending, bestVer, staleShown, cacheBehind, snapRegressed

vars == <<serverVer, snapVer, cacheVer, pending, bestVer, staleShown, cacheBehind, snapRegressed>>

Vers == 0..MaxVer

Init ==
  /\ serverVer = 1
  /\ snapVer = 1
  /\ cacheVer = 0
  /\ pending = {}
  /\ bestVer = 0
  /\ staleShown = FALSE
  /\ cacheBehind = FALSE
  /\ snapRegressed = FALSE

ServerChange ==
  /\ serverVer < MaxVer
  /\ serverVer' = serverVer + 1
  /\ UNCHANGED <<snapVer, cacheVer, pending, bestVer, staleShown, cacheBehind, snapRegressed>>

SnapshotRefresh ==
  /\ \E v \in 1..serverVer :
       /\ v # snapVer
       /\ IF Mut = "regressSnapshot" THEN TRUE ELSE v > snapVer
       /\ snapVer' = v
       /\ snapRegressed' = (snapRegressed \/ v < snapVer)
  /\ UNCHANGED <<serverVer, cacheVer, pending, bestVer, staleShown, cacheBehind>>

AskDetail ==
  /\ cacheVer # snapVer
  /\ Cardinality(pending) < MaxPending
  /\ pending' = pending \cup {[floor |-> serverVer]}
  /\ UNCHANGED <<serverVer, snapVer, cacheVer, bestVer, staleShown, cacheBehind, snapRegressed>>

AnswerDetail(r, v) ==
  /\ r \in pending
  /\ v \in r.floor..serverVer
  /\ pending' = pending \ {r}
  /\ cacheVer' = v
  /\ bestVer' = IF v > bestVer THEN v ELSE bestVer
  /\ cacheBehind' = (cacheBehind \/ v < cacheVer)
  /\ staleShown' = (staleShown \/ (Mut = "applyAnyVersion" /\ v # snapVer))
  /\ UNCHANGED <<serverVer, snapVer, snapRegressed>>

Idle == UNCHANGED vars

Next ==
  \/ ServerChange
  \/ SnapshotRefresh
  \/ AskDetail
  \/ \E r \in pending, v \in 1..serverVer : AnswerDetail(r, v)
  \/ Idle

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ serverVer \in 1..MaxVer
  /\ snapVer \in 1..MaxVer
  /\ cacheVer \in Vers
  /\ bestVer \in Vers
  /\ pending \subseteq [floor: 1..MaxVer]
  /\ staleShown \in BOOLEAN
  /\ cacheBehind \in BOOLEAN
  /\ snapRegressed \in BOOLEAN

SnapshotNeverAhead == snapVer <= serverVer

SnapshotNeverGoesBack == ~snapRegressed

NoStaleSpec == ~staleShown

CacheHoldsNewestAnswer == ~cacheBehind
====
