---- MODULE TranscriptScrollAnchor ----
\* Formal state-machine model for transcript scrolling, trace-disclosure hold,
\* top-of-reply anchoring (Worker / Helper / Side Chat), and auto-loading earlier
\* records with scroll-anchor preservation:
\*   apps/nsh/src/lib/transcript-follow.ts
\*   apps/nsh/src/components/ConversationPane.tsx
\*   apps/nsh/src/components/TaskThreadTab.tsx
\*   apps/nsh/src/components/SideChatTab.tsx
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "yankOnTraceToggle"        clicking Thinking/work-trace does not hold scroll, jumping to bottom
\*   "jumpToBottomOnLongReply"  top-of-reply mode follows growing reply to the bottom instead of its top
\*   "skipAnchorPreserve"       auto-loading earlier records prepends content without compensating scrollOffset
\*   "autoLoadDuplicateRequest" allows auto-load to re-enter while loading or in error state
\*   "yankOnStreamGrowAfterScrollUp" fails to unpin on small near-end/concurrent scroll-up and drags back to bottom
\*   "rePinOnProgrammaticEcho"  stale programmatic scroll-to-end echo clears hold and re-pins reader

EXTENDS Naturals

CONSTANTS Mut

VARIABLES
  mode,
  pinned,
  held,
  replyAnchored,
  earlierState,
  scrollOffset,
  contentHeight,
  replyTop,
  viewportHeight,
  traceClicked,
  progFollowPending,
  suppressRePinEcho,
  draggedDownWhileUnpinned,
  yankedOnTrace,
  jumpedToBottomOnLongReply,
  lostAnchorOnPrepend,
  duplicateAutoLoad

vars == <<mode, pinned, held, replyAnchored, earlierState,
          scrollOffset, contentHeight, replyTop, viewportHeight,
          traceClicked, progFollowPending, suppressRePinEcho,
          draggedDownWhileUnpinned, yankedOnTrace,
          jumpedToBottomOnLongReply, lostAnchorOnPrepend,
          duplicateAutoLoad>>

MaxH == 12
VP == 4
TopThreshold == 1
NearEnd == 1

MaxScroll(h) == IF h > VP THEN h - VP ELSE 0
ReplyTarget(rt, h) == IF rt < MaxScroll(h) THEN rt ELSE MaxScroll(h)

Init ==
  /\ mode \in {"bottom", "top-of-reply"}
  /\ pinned = TRUE
  /\ held = FALSE
  /\ replyAnchored = FALSE
  /\ earlierState = "idle"
  /\ viewportHeight = VP
  /\ contentHeight = 6
  /\ replyTop = 4
  /\ scrollOffset = IF mode = "bottom" THEN MaxScroll(6) ELSE 0
  /\ traceClicked = FALSE
  /\ progFollowPending = FALSE
  /\ suppressRePinEcho = FALSE
  /\ draggedDownWhileUnpinned = FALSE
  /\ yankedOnTrace = FALSE
  /\ jumpedToBottomOnLongReply = FALSE
  /\ lostAnchorOnPrepend = FALSE
  /\ duplicateAutoLoad = FALSE

UserScrollUp ==
  /\ scrollOffset > 0
  /\ \E d \in {1, 2}:
       LET next == IF scrollOffset >= d THEN scrollOffset - d ELSE 0 IN
         /\ scrollOffset' = next
         /\ IF Mut = "yankOnStreamGrowAfterScrollUp" /\ MaxScroll(contentHeight) - next <= NearEnd
              THEN /\ held' = held
                   /\ pinned' = pinned
                   /\ UNCHANGED <<progFollowPending, suppressRePinEcho>>
              ELSE /\ held' = TRUE
                   /\ pinned' = FALSE
                   /\ suppressRePinEcho' = (suppressRePinEcho \/ progFollowPending)
                   /\ progFollowPending' = FALSE
  /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, replyAnchored, earlierState, contentHeight, replyTop,
                 viewportHeight, draggedDownWhileUnpinned, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend,
                 duplicateAutoLoad>>

UserScrollUpDuringStream ==
  /\ contentHeight + 1 <= MaxH
  /\ scrollOffset > 0
  /\ LET newH == contentHeight + 1
         next == scrollOffset - 1 IN
       /\ contentHeight' = newH
       /\ IF Mut = "yankOnStreamGrowAfterScrollUp" /\ pinned /\ ~held
            THEN /\ scrollOffset' = MaxScroll(newH)
                 /\ draggedDownWhileUnpinned' =
                      (draggedDownWhileUnpinned \/ MaxScroll(newH) > next)
                 /\ pinned' = TRUE
                 /\ held' = FALSE
                 /\ progFollowPending' = (mode = "bottom")
                 /\ UNCHANGED suppressRePinEcho
            ELSE /\ scrollOffset' = next
                 /\ held' = TRUE
                 /\ pinned' = FALSE
                 /\ suppressRePinEcho' = (suppressRePinEcho \/ progFollowPending)
                 /\ progFollowPending' = FALSE
                 /\ UNCHANGED draggedDownWhileUnpinned
  /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, replyAnchored, earlierState, replyTop,
                 viewportHeight, yankedOnTrace, jumpedToBottomOnLongReply,
                 lostAnchorOnPrepend, duplicateAutoLoad>>

ProgrammaticEchoAfterDetach ==
  /\ suppressRePinEcho
  /\ ~pinned
  /\ IF Mut = "rePinOnProgrammaticEcho"
       THEN /\ held' = FALSE
            /\ pinned' = TRUE
            /\ suppressRePinEcho' = FALSE
            /\ scrollOffset' = MaxScroll(contentHeight)
            /\ draggedDownWhileUnpinned' = TRUE
       ELSE /\ suppressRePinEcho' = FALSE
            /\ UNCHANGED <<held, pinned, scrollOffset, draggedDownWhileUnpinned>>
  /\ UNCHANGED <<mode, replyAnchored, earlierState, contentHeight, replyTop,
                 viewportHeight, traceClicked, progFollowPending, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend,
                 duplicateAutoLoad>>

UserScrollDown ==
  /\ scrollOffset < MaxScroll(contentHeight)
  /\ LET next == MaxScroll(contentHeight) IN
       /\ scrollOffset' = next
       /\ held' = FALSE
       /\ pinned' = TRUE
       /\ progFollowPending' = FALSE
       /\ suppressRePinEcho' = FALSE
       /\ traceClicked' = FALSE
       /\ UNCHANGED <<mode, replyAnchored, earlierState, contentHeight, replyTop,
                      viewportHeight, draggedDownWhileUnpinned, yankedOnTrace,
                      jumpedToBottomOnLongReply, lostAnchorOnPrepend,
                      duplicateAutoLoad>>

AutoLoadStart ==
  /\ scrollOffset <= TopThreshold
  /\ IF Mut = "autoLoadDuplicateRequest"
       THEN /\ duplicateAutoLoad' = (duplicateAutoLoad \/ earlierState \in {"loading", "error"})
            /\ earlierState' = "loading"
       ELSE /\ earlierState = "idle"
            /\ earlierState' = "loading"
            /\ UNCHANGED duplicateAutoLoad
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, scrollOffset, contentHeight,
                 replyTop, viewportHeight, traceClicked, progFollowPending,
                 suppressRePinEcho, draggedDownWhileUnpinned, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend>>

AutoLoadSuccess ==
  /\ earlierState = "loading"
  /\ contentHeight + 2 <= MaxH
  /\ LET delta == 2 IN
       /\ contentHeight' = contentHeight + delta
       /\ replyTop' = replyTop + delta
       /\ earlierState' = "idle"
       /\ IF Mut = "skipAnchorPreserve"
            THEN /\ scrollOffset' = scrollOffset
                 /\ lostAnchorOnPrepend' = (lostAnchorOnPrepend \/ delta > 0)
            ELSE /\ scrollOffset' = scrollOffset + delta
                 /\ UNCHANGED lostAnchorOnPrepend
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, viewportHeight,
                 traceClicked, progFollowPending, suppressRePinEcho,
                 draggedDownWhileUnpinned, yankedOnTrace,
                 jumpedToBottomOnLongReply, duplicateAutoLoad>>

AutoLoadFail ==
  /\ earlierState = "loading"
  /\ earlierState' = "error"
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, scrollOffset, contentHeight,
                 replyTop, viewportHeight, traceClicked, progFollowPending,
                 suppressRePinEcho, draggedDownWhileUnpinned, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend,
                 duplicateAutoLoad>>

AutoLoadRetry ==
  /\ earlierState = "error"
  /\ earlierState' = "loading"
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, scrollOffset, contentHeight,
                 replyTop, viewportHeight, traceClicked, progFollowPending,
                 suppressRePinEcho, draggedDownWhileUnpinned, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend,
                 duplicateAutoLoad>>

TraceToggle ==
  /\ contentHeight + 1 <= MaxH
  /\ contentHeight' = contentHeight + 1
  /\ traceClicked' = TRUE
  /\ IF Mut = "yankOnTraceToggle"
       THEN /\ scrollOffset' = MaxScroll(contentHeight + 1)
            /\ yankedOnTrace' = (yankedOnTrace \/ scrollOffset < MaxScroll(contentHeight + 1))
            /\ UNCHANGED <<pinned, held, progFollowPending, suppressRePinEcho>>
       ELSE /\ held' = TRUE
            /\ pinned' = FALSE
            /\ scrollOffset' = scrollOffset
            /\ suppressRePinEcho' = (suppressRePinEcho \/ progFollowPending)
            /\ progFollowPending' = FALSE
            /\ UNCHANGED yankedOnTrace
  /\ UNCHANGED <<mode, replyAnchored, earlierState, replyTop, viewportHeight,
                 draggedDownWhileUnpinned, jumpedToBottomOnLongReply,
                 lostAnchorOnPrepend, duplicateAutoLoad>>

StreamReplyStart ==
  /\ contentHeight + 2 <= MaxH
  /\ pinned /\ ~held
  /\ LET newTop == contentHeight
         newH == contentHeight + 2 IN
       /\ contentHeight' = newH
       /\ replyTop' = newTop
       /\ replyAnchored' = TRUE
       /\ scrollOffset' =
            IF mode = "bottom"
              THEN MaxScroll(newH)
              ELSE ReplyTarget(newTop, newH)
       /\ progFollowPending' = (mode = "bottom")
  /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, pinned, held, earlierState, viewportHeight,
                 suppressRePinEcho, draggedDownWhileUnpinned, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend,
                 duplicateAutoLoad>>

StreamReplyGrow ==
  /\ replyAnchored
  /\ contentHeight + 2 <= MaxH
  /\ LET newH == contentHeight + 2 IN
       /\ contentHeight' = newH
       /\ IF pinned /\ ~held
            THEN /\ IF mode = "bottom"
                      THEN /\ scrollOffset' = MaxScroll(newH)
                           /\ progFollowPending' = TRUE
                           /\ UNCHANGED <<jumpedToBottomOnLongReply, draggedDownWhileUnpinned>>
                      ELSE IF Mut = "jumpToBottomOnLongReply"
                             THEN /\ scrollOffset' = MaxScroll(newH)
                                  /\ jumpedToBottomOnLongReply' =
                                       (jumpedToBottomOnLongReply \/ MaxScroll(newH) > ReplyTarget(replyTop, newH))
                                  /\ UNCHANGED <<progFollowPending, draggedDownWhileUnpinned>>
                             ELSE /\ scrollOffset' = ReplyTarget(replyTop, newH)
                                  /\ UNCHANGED <<jumpedToBottomOnLongReply, progFollowPending, draggedDownWhileUnpinned>>
            ELSE IF Mut = "yankOnStreamGrowAfterScrollUp" /\ mode = "bottom"
                   THEN /\ scrollOffset' = MaxScroll(newH)
                        /\ draggedDownWhileUnpinned' =
                             (draggedDownWhileUnpinned \/ MaxScroll(newH) > scrollOffset)
                        /\ UNCHANGED <<jumpedToBottomOnLongReply, progFollowPending>>
                   ELSE UNCHANGED <<scrollOffset, jumpedToBottomOnLongReply,
                                    draggedDownWhileUnpinned, progFollowPending>>
  /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, earlierState, replyTop, viewportHeight,
                 suppressRePinEcho, yankedOnTrace, lostAnchorOnPrepend,
                 duplicateAutoLoad>>

SendMessage ==
  /\ contentHeight + 1 <= MaxH
  /\ LET newH == contentHeight + 1 IN
       /\ contentHeight' = newH
       /\ pinned' = TRUE
       /\ held' = FALSE
       /\ replyAnchored' = FALSE
       /\ scrollOffset' = MaxScroll(newH)
       /\ progFollowPending' = (mode = "bottom")
       /\ suppressRePinEcho' = FALSE
       /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, earlierState, replyTop, viewportHeight,
                 draggedDownWhileUnpinned, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend,
                 duplicateAutoLoad>>

Next ==
  \/ UserScrollUp
  \/ UserScrollUpDuringStream
  \/ ProgrammaticEchoAfterDetach
  \/ UserScrollDown
  \/ AutoLoadStart
  \/ AutoLoadSuccess
  \/ AutoLoadFail
  \/ AutoLoadRetry
  \/ TraceToggle
  \/ StreamReplyStart
  \/ StreamReplyGrow
  \/ SendMessage

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ mode \in {"bottom", "top-of-reply"}
  /\ pinned \in BOOLEAN
  /\ held \in BOOLEAN
  /\ replyAnchored \in BOOLEAN
  /\ earlierState \in {"idle", "loading", "error"}
  /\ scrollOffset \in 0..MaxH
  /\ contentHeight \in 0..MaxH
  /\ replyTop \in 0..MaxH
  /\ viewportHeight = VP
  /\ traceClicked \in BOOLEAN
  /\ progFollowPending \in BOOLEAN
  /\ suppressRePinEcho \in BOOLEAN
  /\ draggedDownWhileUnpinned \in BOOLEAN

InvTraceToggleHoldsScroll == ~yankedOnTrace
InvTopOfReplyHoldsTop == ~jumpedToBottomOnLongReply
InvPrependPreservesAnchor == ~lostAnchorOnPrepend
InvNoDuplicateAutoLoad == ~duplicateAutoLoad
InvScrollUpStaysFreeDuringStream == ~draggedDownWhileUnpinned
====
