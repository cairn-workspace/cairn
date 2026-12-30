---- MODULE WorkerDispatchActiveDedup ----
EXTENDS Naturals
(*
  Active dispatch dedup window (2 min) for two distinct deliverables sharing the forwarded owner prompt.
  Key = IF Mut = "noTitleKey" THEN shared prompt ELSE title (fixed activeDispatchDedupFingerprint).
  On a dedup hit, the new call is linked to the session owning that key (old linkWorkerTodoAndWatch behavior).
  Mut negative controls (header):
  - Mut = "noTitleKey" omits title from the active-dedup key and breaks DistinctTitlesNotAliased.
  - Mut = "noDedup" allocates a fresh session on exact repeat and breaks ExactRepeatReusesFirstSession.
*)
CONSTANT Mut

Titles == {"tA", "tB"}
Keys == {"prompt", "tA", "tB"}
MaxSteps == 3

VARIABLES step, nextSid, activeKeys, keySid, titleSession, repeatSid

vars == <<step, nextSid, activeKeys, keySid, titleSession, repeatSid>>

KeyFor(t) == IF Mut = "noTitleKey" THEN "prompt" ELSE t

Init ==
  /\ step = 0
  /\ nextSid = 1
  /\ activeKeys = {}
  /\ keySid = [k \in Keys |-> 0]
  /\ titleSession = [t \in Titles |-> 0]
  /\ repeatSid = 0

Dispatch(t) ==
  /\ step < 2
  /\ t = (IF step = 0 THEN "tA" ELSE "tB")
  /\ LET k == KeyFor(t) IN
     IF k \in activeKeys
     THEN /\ titleSession' = [titleSession EXCEPT ![t] = keySid[k]]
          /\ UNCHANGED <<activeKeys, keySid, nextSid>>
     ELSE /\ activeKeys' = activeKeys \cup {k}
          /\ keySid' = [keySid EXCEPT ![k] = nextSid]
          /\ titleSession' = [titleSession EXCEPT ![t] = nextSid]
          /\ nextSid' = nextSid + 1
  /\ step' = step + 1
  /\ UNCHANGED repeatSid

ExactRepeatA ==
  /\ step = 2
  /\ LET k == KeyFor("tA") IN
     /\ k \in activeKeys
     /\ IF Mut = "noDedup"
        THEN /\ repeatSid' = nextSid
             /\ titleSession' = [titleSession EXCEPT !["tA"] = nextSid]
             /\ nextSid' = nextSid + 1
        ELSE /\ repeatSid' = keySid[k]
             /\ titleSession' = [titleSession EXCEPT !["tA"] = keySid[k]]
             /\ UNCHANGED nextSid
  /\ step' = 3
  /\ UNCHANGED <<activeKeys, keySid>>

Next == Dispatch("tA") \/ Dispatch("tB") \/ ExactRepeatA

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ step \in 0..MaxSteps
  /\ nextSid \in 1..4
  /\ activeKeys \subseteq Keys
  /\ repeatSid \in 0..4

DistinctTitlesNotAliased ==
  step >= 2 => (titleSession["tA"] # 0 /\ titleSession["tB"] # 0 /\ titleSession["tA"] # titleSession["tB"])

ExactRepeatReusesFirstSession ==
  step = 3 => (repeatSid = titleSession["tA"] /\ nextSid = 3)
====
