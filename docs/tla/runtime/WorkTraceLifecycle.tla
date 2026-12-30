---- MODULE WorkTraceLifecycle ----
\* WorkTraceDisclosure lifecycle across initial thinking, multi-burst command
\* execution, user peeking, single-thought settling, and unified turn collapse:
\* - Active multi-section runs never dirty userExpanded/outer state, so settling
\*   with !peeking collapses atomically on frame 0 without a double-snap.
\* - Auto-collapsing active -> settled (!peeking) never triggers a Collapsible
\*   reveal duplicate underneath the newly mounted trace-turn trigger (height
\*   never spikes above pre-collapse height).
\* - If the owner opened a step while active (peeking = TRUE), settling keeps
\*   that step open until the owner explicitly closes the trace.
\* - Settling a lone thinking step into "Thought for Xs" keeps the same
\*   TraceDisclosure tree without unmounting and discarding expanded thought
\*   state.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "staleOuterOnMultiSection" multi-section active sets outer = TRUE, causing
\*                              a frame-0 open trigger before deferred collapse
\*   "revealOnAutoCollapse"     auto-collapse keeps Collapsible reveal = TRUE,
\*                              causing trigger + collapsing content height spike
\*   "dropPeekOnSettle"         settling ignores peeking and yanks open step shut
\*   "remountSingleThought"     settling a lone thought switches into a separate
\*                              branch, destroying peeking/expanded state

EXTENDS Naturals

CONSTANT Mut

VARIABLES
  phase,
  shape,
  peeking,
  userExpanded,
  staleOuter,
  isOpen,
  showTrigger,
  doubleSnap,
  heightSpike,
  remountedThought

vars == <<
  phase, shape, peeking, userExpanded, staleOuter,
  isOpen, showTrigger, doubleSnap, heightSpike, remountedThought
>>

Phases == {"active", "settled", "stopped", "failed"}
Shapes == {"empty", "thinking", "burst", "multi_section"}

IsPinned(p, sh) ==
  p = "active" \/ p = "stopped" \/ (p = "settled" /\ sh = "thinking")

ComputeOpen(p, sh, peek, uExp, outer) ==
  IsPinned(p, sh)
  \/ (IF Mut = "dropPeekOnSettle" THEN FALSE ELSE peek)
  \/ uExp
  \/ outer

Init ==
  /\ phase = "active"
  /\ shape = "empty"
  /\ peeking = FALSE
  /\ userExpanded = FALSE
  /\ staleOuter = FALSE
  /\ isOpen = TRUE
  /\ showTrigger = FALSE
  /\ doubleSnap = FALSE
  /\ heightSpike = FALSE
  /\ remountedThought = FALSE

AdvanceShape(nextShape) ==
  /\ phase = "active"
  /\ nextShape \in Shapes
  /\ nextShape /= shape
  /\ shape' = nextShape
  /\ staleOuter' = IF Mut = "staleOuterOnMultiSection" /\ nextShape = "multi_section"
                   THEN TRUE
                   ELSE staleOuter
  /\ isOpen' = ComputeOpen("active", nextShape, peeking, userExpanded, staleOuter')
  /\ showTrigger' = FALSE
  /\ UNCHANGED <<phase, peeking, userExpanded, doubleSnap, heightSpike, remountedThought>>

TogglePeek ==
  /\ phase = "active"
  /\ shape \in {"thinking", "burst", "multi_section"}
  /\ peeking' = ~peeking
  /\ isOpen' = ComputeOpen("active", shape, peeking', userExpanded, staleOuter)
  /\ UNCHANGED <<phase, shape, userExpanded, staleOuter, showTrigger, doubleSnap, heightSpike, remountedThought>>

Settle ==
  /\ phase = "active"
  /\ shape /= "empty"
  /\ LET nextPinned == IsPinned("settled", shape)
         nextShowTrigger == ~nextPinned
         nextOpen == ComputeOpen("settled", shape, peeking, userExpanded, staleOuter)
         autoCollapse == nextShowTrigger /\ ~peeking /\ ~userExpanded
     IN /\ phase' = "settled"
        /\ showTrigger' = nextShowTrigger
        /\ isOpen' = nextOpen
        /\ doubleSnap' = (doubleSnap \/ (autoCollapse /\ nextOpen))
        /\ heightSpike' = (heightSpike \/ (autoCollapse /\ Mut = "revealOnAutoCollapse"))
        /\ remountedThought' = (remountedThought \/ (shape = "thinking" /\ peeking /\ Mut = "remountSingleThought"))
        /\ peeking' = IF shape = "thinking" /\ Mut = "remountSingleThought" THEN FALSE ELSE peeking
        /\ staleOuter' = FALSE
        /\ UNCHANGED <<shape, userExpanded>>

UserToggleTurn ==
  /\ phase \in {"settled", "failed"}
  /\ showTrigger
  /\ LET nextExpanded == ~isOpen
     IN /\ userExpanded' = nextExpanded
        /\ peeking' = FALSE
        /\ isOpen' = ComputeOpen(phase, shape, FALSE, nextExpanded, FALSE)
        /\ UNCHANGED <<phase, shape, staleOuter, showTrigger, doubleSnap, heightSpike, remountedThought>>

Reactivate ==
  /\ phase = "settled"
  /\ phase' = "active"
  /\ userExpanded' = FALSE
  /\ staleOuter' = FALSE
  /\ showTrigger' = FALSE
  /\ isOpen' = TRUE
  /\ UNCHANGED <<shape, peeking, doubleSnap, heightSpike, remountedThought>>

StopOrFail(nextPhase) ==
  /\ phase = "active"
  /\ nextPhase \in {"stopped", "failed"}
  /\ phase' = nextPhase
  /\ showTrigger' = ~IsPinned(nextPhase, shape)
  /\ isOpen' = ComputeOpen(nextPhase, shape, peeking, userExpanded, FALSE)
  /\ staleOuter' = FALSE
  /\ UNCHANGED <<shape, peeking, userExpanded, doubleSnap, heightSpike, remountedThought>>

Next ==
  \/ AdvanceShape("thinking")
  \/ AdvanceShape("burst")
  \/ AdvanceShape("multi_section")
  \/ TogglePeek
  \/ Settle
  \/ UserToggleTurn
  \/ Reactivate
  \/ StopOrFail("stopped")
  \/ StopOrFail("failed")

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in Phases
  /\ shape \in Shapes
  /\ peeking \in BOOLEAN
  /\ userExpanded \in BOOLEAN
  /\ staleOuter \in BOOLEAN
  /\ isOpen \in BOOLEAN
  /\ showTrigger \in BOOLEAN
  /\ doubleSnap \in BOOLEAN
  /\ heightSpike \in BOOLEAN
  /\ remountedThought \in BOOLEAN

NoDoubleSnapOnSettle == ~doubleSnap

NoHeightSpikeOnAutoCollapse == ~heightSpike

PeekingPreservedOnSettle == (phase = "settled" /\ peeking) => isOpen

UnifiedTreePreservesThought == ~remountedThought
====
