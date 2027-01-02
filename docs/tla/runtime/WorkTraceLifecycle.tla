---- MODULE WorkTraceLifecycle ----
\* WorkTraceDisclosure lifecycle across historical mount, initial thinking,
\* multi-burst command execution, multi-row user peeking, settle promotion,
\* user-expanded reactivation, Coordinator trailing->before relocation,
\* single-thought settling, and smooth unified turn collapse:
\* - Active multi-section runs never dirty userExpanded/outer state, so settling
\*   with !peeking and !userExpanded flips isOpen = FALSE atomically on frame 0
\*   without double-snap.
\* - Auto-collapsing a live run (everActive = TRUE, active -> settled, !peeking,
\*   !userExpanded) enables smooth Collapsible reveal animation (reveal = TRUE)
\*   instead of an abrupt 0ms snap.
\* - Historical settled turns mounted from storage (everActive = FALSE,
\*   !userToggled) keep reveal = FALSE so initial mount never flickers.
\* - Opening multiple steps/groups tracks a count (openPeeks) so closing one
\*   row never drops another open row; settling promotes peeking into
\*   userExpanded (without flipping userToggled) so closing the last inner
\*   row after settle never collapses the outer trace.
\* - Explicitly expanding the "Worked for Xs" turn preserves userExpanded (and
\*   its flat layout) across reactivation and settle.
\* - Relocating a live Coordinator work item from trailing to before(msg) keeps
\*   its identity and disclosure state (everActive, openPeeks, userExpanded,
\*   revealActive) without unmounting and snapping shut.
\* - Settling a lone thinking step into "Thought for Xs" keeps the same
\*   TraceDisclosure tree without unmounting and discarding expanded thought
\*   state.
\* - A turn that asked the owner something has not ended: its steps stay open
\*   until the answer arrives, then fold like those of any other turn.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "staleOuterOnMultiSection"     multi-section active sets outer = TRUE, causing
\*                                  a frame-0 open trigger before deferred collapse
\*   "instantSnapOnLiveSettle"      auto-collapse from active sets reveal = FALSE,
\*                                  causing an abrupt 0ms snap instead of smooth fold
\*   "revealOnHistoryMount"         historical settled turn enables reveal = TRUE on
\*                                  initial mount, causing mount flicker
\*   "dropPeekOnSettle"             settling ignores peeking and yanks open step shut
\*   "remountSingleThought"         settling a lone thought switches into a separate
\*                                  branch, destroying peeking/expanded state
\*   "clobberMultiPeek"             closing one peeked row resets openPeeks to 0
\*   "wipeUserExpandedOnReactivate" reactivating clears userExpanded = FALSE
\*   "dropStateOnRelocate"          Coordinator trailing->before remounts fresh state
\*   "foldWhileWaiting"             a turn that asked the owner something is drawn as
\*                                  settled, so its steps fold before the answer

EXTENDS Naturals

CONSTANT Mut

VARIABLES
  phase,
  shape,
  everActive,
  openPeeks,
  userExpanded,
  userToggled,
  staleOuter,
  isOpen,
  showTrigger,
  revealActive,
  doubleSnap,
  remountedThought,
  instantSnapOnRelocate,
  peekClosedWrongly,
  userExpandedWiped

vars == <<
  phase, shape, everActive, openPeeks, userExpanded, userToggled, staleOuter,
  isOpen, showTrigger, revealActive, doubleSnap, remountedThought,
  instantSnapOnRelocate, peekClosedWrongly, userExpandedWiped
>>

Phases == {"active", "waiting", "settled", "stopped", "failed"}
Shapes == {"empty", "thinking", "burst", "multi_section"}

IsPinned(p, sh) ==
  p = "active" \/ p = "stopped"
  \/ (p = "waiting" /\ Mut /= "foldWhileWaiting")
  \/ (p = "settled" /\ sh = "thinking")

Peeking(n) == n > 0

ComputeOpen(p, sh, peekCount, uExp, outer) ==
  IsPinned(p, sh)
  \/ (IF Mut = "dropPeekOnSettle" THEN FALSE ELSE Peeking(peekCount))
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
  /\ openPeeks = 0
  /\ userExpanded = FALSE
  /\ userToggled = FALSE
  /\ staleOuter = FALSE
  /\ showTrigger = ~IsPinned(phase, shape)
  /\ isOpen = ComputeOpen(phase, shape, 0, FALSE, FALSE)
  /\ revealActive = ComputeReveal(phase, shape, everActive, FALSE)
  /\ doubleSnap = FALSE
  /\ remountedThought = FALSE
  /\ instantSnapOnRelocate = FALSE
  /\ peekClosedWrongly = FALSE
  /\ userExpandedWiped = FALSE

AdvanceShape(nextShape) ==
  /\ phase = "active"
  /\ nextShape \in Shapes
  /\ nextShape /= shape
  /\ shape' = nextShape
  /\ staleOuter' = IF Mut = "staleOuterOnMultiSection" /\ nextShape = "multi_section"
                   THEN TRUE
                   ELSE staleOuter
  /\ isOpen' = ComputeOpen("active", nextShape, openPeeks, userExpanded, staleOuter')
  /\ showTrigger' = FALSE
  /\ revealActive' = FALSE
  /\ UNCHANGED <<phase, everActive, openPeeks, userExpanded, userToggled,
                 doubleSnap, remountedThought, instantSnapOnRelocate,
                 peekClosedWrongly, userExpandedWiped>>

OpenPeek ==
  /\ phase = "active"
  /\ shape \in {"thinking", "burst", "multi_section"}
  /\ openPeeks < 2
  /\ openPeeks' = openPeeks + 1
  /\ isOpen' = ComputeOpen("active", shape, openPeeks', userExpanded, staleOuter)
  /\ UNCHANGED <<phase, shape, everActive, userExpanded, userToggled, staleOuter,
                 showTrigger, revealActive, doubleSnap, remountedThought,
                 instantSnapOnRelocate, peekClosedWrongly, userExpandedWiped>>

ClosePeek ==
  /\ phase = "active"
  /\ openPeeks > 0
  /\ openPeeks' = IF Mut = "clobberMultiPeek" THEN 0 ELSE openPeeks - 1
  /\ peekClosedWrongly' = (peekClosedWrongly \/ (openPeeks > 1 /\ openPeeks' = 0))
  /\ isOpen' = ComputeOpen("active", shape, openPeeks', userExpanded, staleOuter)
  /\ UNCHANGED <<phase, shape, everActive, userExpanded, userToggled, staleOuter,
                 showTrigger, revealActive, doubleSnap, remountedThought,
                 instantSnapOnRelocate, userExpandedWiped>>

Ask ==
  /\ phase = "active"
  /\ shape /= "empty"
  /\ phase' = "waiting"
  /\ showTrigger' = ~IsPinned("waiting", shape)
  /\ isOpen' = ComputeOpen("waiting", shape, openPeeks, userExpanded, FALSE)
  /\ revealActive' = ComputeReveal("waiting", shape, everActive, userToggled)
  /\ staleOuter' = FALSE
  /\ UNCHANGED <<shape, everActive, openPeeks, userExpanded, userToggled,
                 doubleSnap, remountedThought, instantSnapOnRelocate,
                 peekClosedWrongly, userExpandedWiped>>

Settle ==
  /\ phase \in {"active", "waiting"}
  /\ shape /= "empty"
  /\ LET nextPinned == IsPinned("settled", shape)
         nextShowTrigger == ~nextPinned
         nextUserExpanded == IF ~nextPinned /\ Peeking(openPeeks) /\ Mut /= "dropPeekOnSettle"
                             THEN TRUE
                             ELSE userExpanded
         nextOpen == ComputeOpen("settled", shape, openPeeks, nextUserExpanded, staleOuter)
         nextReveal == ComputeReveal("settled", shape, everActive, userToggled)
         autoCollapse == nextShowTrigger /\ ~Peeking(openPeeks) /\ ~nextUserExpanded
     IN /\ phase' = "settled"
        /\ showTrigger' = nextShowTrigger
        /\ isOpen' = nextOpen
        /\ revealActive' = nextReveal
        /\ doubleSnap' = (doubleSnap \/ (autoCollapse /\ nextOpen))
        /\ remountedThought' = (remountedThought \/ (shape = "thinking" /\ Peeking(openPeeks) /\ Mut = "remountSingleThought"))
        /\ openPeeks' = IF shape = "thinking" /\ Mut = "remountSingleThought" THEN 0 ELSE openPeeks
        /\ userExpanded' = nextUserExpanded
        /\ staleOuter' = FALSE
        /\ UNCHANGED <<shape, everActive, userToggled, instantSnapOnRelocate,
                       peekClosedWrongly, userExpandedWiped>>

RelocateAndSettle ==
  /\ phase = "active"
  /\ shape \in {"burst", "multi_section"}
  /\ IF Mut = "dropStateOnRelocate"
     THEN /\ phase' = "settled"
          /\ everActive' = FALSE
          /\ openPeeks' = 0
          /\ userExpanded' = FALSE
          /\ userToggled' = FALSE
          /\ staleOuter' = FALSE
          /\ showTrigger' = TRUE
          /\ isOpen' = FALSE
          /\ revealActive' = FALSE
          /\ instantSnapOnRelocate' = TRUE
          /\ UNCHANGED <<shape, doubleSnap, remountedThought, peekClosedWrongly, userExpandedWiped>>
     ELSE /\ LET nextUserExpanded == IF Peeking(openPeeks) /\ Mut /= "dropPeekOnSettle"
                                     THEN TRUE
                                     ELSE userExpanded
                 nextOpen == ComputeOpen("settled", shape, openPeeks, nextUserExpanded, staleOuter)
                 nextReveal == ComputeReveal("settled", shape, everActive, userToggled)
                 autoCollapse == ~Peeking(openPeeks) /\ ~nextUserExpanded
             IN /\ phase' = "settled"
                /\ showTrigger' = TRUE
                /\ isOpen' = nextOpen
                /\ revealActive' = nextReveal
                /\ doubleSnap' = (doubleSnap \/ (autoCollapse /\ nextOpen))
                /\ userExpanded' = nextUserExpanded
                /\ staleOuter' = FALSE
                /\ UNCHANGED <<shape, everActive, openPeeks, userToggled,
                               remountedThought, instantSnapOnRelocate,
                               peekClosedWrongly, userExpandedWiped>>

UserToggleTurn ==
  /\ phase \in {"settled", "failed"}
  /\ showTrigger
  /\ LET nextExpanded == ~isOpen
     IN /\ userExpanded' = nextExpanded
        /\ userToggled' = TRUE
        /\ openPeeks' = 0
        /\ isOpen' = ComputeOpen(phase, shape, 0, nextExpanded, FALSE)
        /\ revealActive' = ComputeReveal(phase, shape, everActive, TRUE)
        /\ UNCHANGED <<phase, shape, everActive, staleOuter, showTrigger,
                       doubleSnap, remountedThought, instantSnapOnRelocate,
                       peekClosedWrongly, userExpandedWiped>>

Reactivate ==
  /\ phase = "settled"
  /\ phase' = "active"
  /\ everActive' = TRUE
  /\ userExpanded' = IF Mut = "wipeUserExpandedOnReactivate" THEN FALSE ELSE userExpanded
  /\ userExpandedWiped' = (userExpandedWiped \/ (userExpanded /\ ~userExpanded'))
  /\ userToggled' = IF Mut = "wipeUserExpandedOnReactivate" THEN FALSE
                    ELSE IF userExpanded THEN userToggled
                    ELSE FALSE
  /\ staleOuter' = FALSE
  /\ showTrigger' = FALSE
  /\ isOpen' = TRUE
  /\ revealActive' = FALSE
  /\ UNCHANGED <<shape, openPeeks, doubleSnap, remountedThought, instantSnapOnRelocate,
                 peekClosedWrongly>>

StopOrFail(nextPhase) ==
  /\ phase = "active"
  /\ nextPhase \in {"stopped", "failed"}
  /\ phase' = nextPhase
  /\ showTrigger' = ~IsPinned(nextPhase, shape)
  /\ isOpen' = ComputeOpen(nextPhase, shape, openPeeks, userExpanded, FALSE)
  /\ revealActive' = ComputeReveal(nextPhase, shape, everActive, userToggled)
  /\ staleOuter' = FALSE
  /\ UNCHANGED <<shape, everActive, openPeeks, userExpanded, userToggled,
                 doubleSnap, remountedThought, instantSnapOnRelocate,
                 peekClosedWrongly, userExpandedWiped>>

Next ==
  \/ AdvanceShape("thinking")
  \/ AdvanceShape("burst")
  \/ AdvanceShape("multi_section")
  \/ OpenPeek
  \/ ClosePeek
  \/ Ask
  \/ Settle
  \/ RelocateAndSettle
  \/ UserToggleTurn
  \/ Reactivate
  \/ StopOrFail("stopped")
  \/ StopOrFail("failed")

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in Phases
  /\ shape \in Shapes
  /\ everActive \in BOOLEAN
  /\ openPeeks \in 0..2
  /\ userExpanded \in BOOLEAN
  /\ userToggled \in BOOLEAN
  /\ staleOuter \in BOOLEAN
  /\ isOpen \in BOOLEAN
  /\ showTrigger \in BOOLEAN
  /\ revealActive \in BOOLEAN
  /\ doubleSnap \in BOOLEAN
  /\ remountedThought \in BOOLEAN
  /\ instantSnapOnRelocate \in BOOLEAN
  /\ peekClosedWrongly \in BOOLEAN
  /\ userExpandedWiped \in BOOLEAN

WaitingStaysOpen == (phase = "waiting") => (isOpen /\ ~showTrigger)

NoDoubleSnapOnSettle == ~doubleSnap

SmoothRevealOnLiveSettle ==
  (phase = "settled" /\ everActive /\ showTrigger /\ ~Peeking(openPeeks) /\ ~userExpanded) => revealActive

NoInitialRevealOnHistoryMount ==
  (phase = "settled" /\ ~everActive /\ ~userToggled) => ~revealActive

PeekingPreservedOnSettle == ((phase = "settled" /\ Peeking(openPeeks)) => isOpen) /\ ~peekClosedWrongly

UserExpandedPreservedOnSettle == ((phase = "settled" /\ userExpanded) => isOpen) /\ ~userExpandedWiped

SmoothRevealAcrossRelocate == ~instantSnapOnRelocate

UnifiedTreePreservesThought == ~remountedThought
====
