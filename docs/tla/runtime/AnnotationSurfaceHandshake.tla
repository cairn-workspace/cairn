---- MODULE AnnotationSurfaceHandshake ----
EXTENDS Naturals

CONSTANT Mut

Surfaces == {"s1", "s2"}
MaxGen == 2

VARIABLES gen, pageLoaded, status, readySurfaces, annotating, inflight

vars == <<gen, pageLoaded, status, readySurfaces, annotating, inflight>>

Init ==
  /\ gen = [s \in Surfaces |-> 1]
  /\ pageLoaded = [s \in Surfaces |-> FALSE]
  /\ status = [s \in Surfaces |-> "pending"]
  /\ readySurfaces = {}
  /\ annotating = "none"
  /\ inflight = {}

PageLoad(s) ==
  /\ ~pageLoaded[s]
  /\ pageLoaded' = [pageLoaded EXCEPT ![s] = TRUE]
  /\ IF Mut = "blindOnLoadReady"
     THEN readySurfaces' = readySurfaces \cup {s}
     ELSE UNCHANGED readySurfaces
  /\ UNCHANGED <<gen, status, annotating, inflight>>

InjectReady(s) ==
  /\ [s |-> s, g |-> gen[s], kind |-> "ready"] \notin inflight
  /\ inflight' = inflight \cup {[s |-> s, g |-> gen[s], kind |-> "ready"]}
  /\ UNCHANGED <<gen, pageLoaded, status, readySurfaces, annotating>>

InjectFailed(s) ==
  /\ [s |-> s, g |-> gen[s], kind |-> "failed"] \notin inflight
  /\ inflight' = inflight \cup {[s |-> s, g |-> gen[s], kind |-> "failed"]}
  /\ UNCHANGED <<gen, pageLoaded, status, readySurfaces, annotating>>

DeliverReady(m) ==
  /\ m \in inflight
  /\ m.kind = "ready"
  /\ inflight' = inflight \ {m}
  /\ IF (m.g = gen[m.s] \/ Mut = "noStaleGenGuard") /\ status[m.s] = "pending"
     THEN /\ status' = [status EXCEPT ![m.s] = IF m.g = gen[m.s] THEN "ready" ELSE status[m.s]]
          /\ readySurfaces' = readySurfaces \cup {m.s}
     ELSE UNCHANGED <<status, readySurfaces>>
  /\ UNCHANGED <<gen, pageLoaded, annotating>>

DeliverFailed(m) ==
  /\ m \in inflight
  /\ m.kind = "failed"
  /\ inflight' = inflight \ {m}
  /\ IF m.g = gen[m.s]
     THEN /\ status' = [status EXCEPT ![m.s] = "degraded"]
          /\ readySurfaces' = readySurfaces \ {m.s}
          /\ annotating' = IF annotating = m.s THEN "none" ELSE annotating
     ELSE UNCHANGED <<status, readySurfaces, annotating>>
  /\ UNCHANGED <<gen, pageLoaded>>

HandshakeTimeout(s) ==
  /\ pageLoaded[s]
  /\ status[s] = "pending"
  /\ status' = [status EXCEPT ![s] = "degraded"]
  /\ readySurfaces' = IF Mut = "keepReadyOnDegraded" THEN readySurfaces \cup {s} ELSE readySurfaces \ {s}
  /\ annotating' = IF annotating = s THEN "none" ELSE annotating
  /\ UNCHANGED <<gen, pageLoaded, inflight>>

SourceChange(s) ==
  /\ gen[s] < MaxGen
  /\ gen' = [gen EXCEPT ![s] = @ + 1]
  /\ pageLoaded' = [pageLoaded EXCEPT ![s] = FALSE]
  /\ status' = [status EXCEPT ![s] = "pending"]
  /\ readySurfaces' = readySurfaces \ {s}
  /\ annotating' = IF Mut = "keepAnnotatingOnSourceChange" THEN annotating ELSE IF annotating = s THEN "none" ELSE annotating
  /\ UNCHANGED inflight

StartAnnotating(s) ==
  /\ s \in readySurfaces
  /\ annotating' = s
  /\ UNCHANGED <<gen, pageLoaded, status, readySurfaces, inflight>>

StopAnnotating ==
  /\ annotating # "none"
  /\ annotating' = "none"
  /\ UNCHANGED <<gen, pageLoaded, status, readySurfaces, inflight>>

Next ==
  \/ \E s \in Surfaces : PageLoad(s)
  \/ \E s \in Surfaces : InjectReady(s)
  \/ \E s \in Surfaces : InjectFailed(s)
  \/ \E m \in inflight : DeliverReady(m)
  \/ \E m \in inflight : DeliverFailed(m)
  \/ \E s \in Surfaces : HandshakeTimeout(s)
  \/ \E s \in Surfaces : SourceChange(s)
  \/ \E s \in Surfaces : StartAnnotating(s)
  \/ StopAnnotating

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ gen \in [Surfaces -> 1..MaxGen]
  /\ pageLoaded \in [Surfaces -> BOOLEAN]
  /\ status \in [Surfaces -> {"pending", "ready", "degraded"}]
  /\ readySurfaces \subseteq Surfaces
  /\ annotating \in Surfaces \cup {"none"}

ReadyRequiresHandshake ==
  \A s \in readySurfaces : status[s] = "ready"

DegradedDisablesAnnotate ==
  \A s \in Surfaces : status[s] = "degraded" => s \notin readySurfaces

AnnotatingRequiresReady ==
  annotating # "none" => annotating \in readySurfaces
====
