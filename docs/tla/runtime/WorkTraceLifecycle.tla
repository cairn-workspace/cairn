---- MODULE WorkTraceLifecycle ----
\* WorkTraceDisclosure lifecycle across historical mount, initial thinking,
\* multi-burst command execution, user peeking, single-thought settling, and
\* smooth unified turn collapse:
\* - Active multi-section runs never dirty userExpanded/outer state, so settling
\*   with !peeking flips isOpen = FALSE atomically on frame 0 without double-snap.
\* - Auto-collapsing a live run (everActive = TRUE, active -> settled, !peeking)
\*   enables smooth Collapsible reveal animation (reveal = TRUE) instead of an
\*   abrupt 0ms snap.
\* - Historical settled turns mounted from storage (everActive = FALSE,
\*   !userToggled) keep reveal = FALSE so initial mount never flickers.
\* - If the owner opened a step while active (peeking = TRUE), settling keeps
\*   that step open until the owner explicitly closes the trace.
\* - Settling a lone thinking step into "Thought for Xs" keeps the same
\*   TraceDisclosure tree without unmounting and discarding expanded thought
\*   state.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "staleOuterOnMultiSection" multi-section active sets outer = TRUE, causing
\*                              a frame-0 open trigger before deferred collapse
\*   "instantSnapOnLiveSettle"  auto-collapse from active sets reveal = FALSE,
\*                              causing an abrupt 0ms snap instead of smooth fold
\*   "revealOnHistoryMount"     historical settled turn enables reveal = TRUE on
\*                              initial mount, causing mount flicker
\*   "dropPeekOnSettle"         settling ignores peeking and yanks open step shut
\*   "remountSingleThought"     settling a lone thought switches into a separate
\*                              branch, destroying peeking/expanded state

EXTENDS Naturals

CONSTANT Mut

VARIABLES
  phase,
  shape,
  everActive,
  peeking,
  userExpanded,
  userToggled,
  staleOuter,
  isOpen,
  showTrigger,
  revealActive,
  doubleSnap,
  remountedThought

vars == <<
  phase, shape, everActive, peeking, userExpanded, userToggled, staleOuter,
  isOpen, showTrigger, revealActive, doubleSnap, remountedThought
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

ComputeReveal(p, sh, wasAct, uTog) ==
  IF IsPinned(p, sh) THEN FALSE
  ELSE IF Mut = "instantSnapOnLiveSettle" THEN uTog
  ELSE IF Mut = "revealOnHistoryMount" THEN TRUE
  ELSE (uTog \/ wasAct)

Init ==
  /\ \/ /\ phase = "active"
        /\ shape = "empty"
        /\ everActive = TRUE
     \/ /\ phase = "settled"
        /\ shape = "burst"
        /\ everActive = FALSE
  /\ peeking = FALSE
  /\ userExpanded = FALSE
  /\ userToggled = FALSE
  /\ staleOuter = FALSE
  /\ showTrigger = ~IsPinned(phase, shape)
  /\ isOpen = ComputeOpen(phase, shape, FALSE, FALSE, FALSE)
  /\ revealActive = ComputeReveal(phase, shape, everActive, FALSE)
  /\ doubleSnap = FALSE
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
  /\ revealActive' = FALSE
  /\ UNCHANGED <<phase, everActive, peeking, userExpanded, userToggled, doubleSnap, remountedThought>>

TogglePeek ==
  /\ phase = "active"
  /\ shape \in {"thinking", "burst", "multi_section"}
  /\ peeking' = ~peeking
  /\ isOpen' = ComputeOpen("active", shape, peeking', userExpanded, staleOuter)
  /\ UNCHANGED <<phase, shape, everActive, userExpanded, userToggled, staleOuter, showTrigger, revealActive, doubleSnap, remountedThought>>

Settle ==
  /\ phase = "active"
  /\ shape /= "empty"
  /\ LET nextPinned == IsPinned("settled", shape)
         nextShowTrigger == ~nextPinned
         nextOpen == ComputeOpen("settled", shape, peeking, userExpanded, staleOuter)
         nextReveal == ComputeReveal("settled", shape, everActive, userToggled)
         autoCollapse == nextShowTrigger /\ ~peeking /\ ~userExpanded
     IN /\ phase' = "settled"
        /\ showTrigger' = nextShowTrigger
        /\ isOpen' = nextOpen
        /\ revealActive' = nextReveal
        /\ doubleSnap' = (doubleSnap \/ (autoCollapse /\ nextOpen))
        /\ remountedThought' = (remountedThought \/ (shape = "thinking" /\ peeking /\ Mut = "remountSingleThought"))
        /\ peeking' = IF shape = "thinking" /\ Mut = "remountSingleThought" THEN FALSE ELSE peeking
        /\ staleOuter' = FALSE
        /\ UNCHANGED <<shape, everActive, userExpanded, userToggled>>

UserToggleTurn ==
  /\ phase \in {"settled", "failed"}
  /\ showTrigger
  /\ LET nextExpanded == ~isOpen
     IN /\ userExpanded' = nextExpanded
        /\ userToggled' = TRUE
        /\ peeking' = FALSE
        /\ isOpen' = ComputeOpen(phase, shape, FALSE, nextExpanded, FALSE)
        /\ revealActive' = ComputeReveal(phase, shape, everActive, TRUE)
        /\ UNCHANGED <<phase, shape, everActive, staleOuter, showTrigger, doubleSnap, remountedThought>>

Reactivate ==
  /\ phase = "settled"
  /\ phase' = "active"
  /\ everActive' = TRUE
  /\ userExpanded' = userExpanded
  /\ userToggled' = IF userExpanded THEN userToggled ELSE FALSE
  /\ staleOuter' = FALSE
  /\ showTrigger' = FALSE
  /\ isOpen' = TRUE
  /\ revealActive' = FALSE
  /\ UNCHANGED <<shape, peeking, doubleSnap, remountedThought>>

StopOrFail(nextPhase) ==
  /\ phase = "active"
  /\ nextPhase \in {"stopped", "failed"}
  /\ phase' = nextPhase
  /\ showTrigger' = ~IsPinned(nextPhase, shape)
  /\ isOpen' = ComputeOpen(nextPhase, shape, peeking, userExpanded, FALSE)
  /\ revealActive' = ComputeReveal(nextPhase, shape, everActive, userToggled)
  /\ staleOuter' = FALSE
  /\ UNCHANGED <<shape, everActive, peeking, userExpanded, userToggled, doubleSnap, remountedThought>>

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
  /\ everActive \in BOOLEAN
  /\ peeking \in BOOLEAN
  /\ userExpanded \in BOOLEAN
  /\ userToggled \in BOOLEAN
  /\ staleOuter \in BOOLEAN
  /\ isOpen \in BOOLEAN
  /\ showTrigger \in BOOLEAN
  /\ revealActive \in BOOLEAN
  /\ doubleSnap \in BOOLEAN
  /\ remountedThought \in BOOLEAN

NoDoubleSnapOnSettle == ~doubleSnap

SmoothRevealOnLiveSettle ==
  (phase = "settled" /\ everActive /\ showTrigger /\ ~peeking /\ ~userExpanded) => revealActive

NoInitialRevealOnHistoryMount ==
  (phase = "settled" /\ ~everActive /\ ~userToggled) => ~revealActive

PeekingPreservedOnSettle == (phase = "settled" /\ peeking) => isOpen

UnifiedTreePreservesThought == ~remountedThought
====
