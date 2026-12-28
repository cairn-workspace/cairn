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
  yankedOnTrace,
  jumpedToBottomOnLongReply,
  lostAnchorOnPrepend,
  duplicateAutoLoad

vars == <<mode, pinned, held, replyAnchored, earlierState,
          scrollOffset, contentHeight, replyTop, viewportHeight,
          traceClicked, yankedOnTrace, jumpedToBottomOnLongReply,
          lostAnchorOnPrepend, duplicateAutoLoad>>

MaxH == 12
VP == 4
TopThreshold == 1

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
  /\ yankedOnTrace = FALSE
  /\ jumpedToBottomOnLongReply = FALSE
  /\ lostAnchorOnPrepend = FALSE
  /\ duplicateAutoLoad = FALSE

UserScrollUp ==
  /\ scrollOffset > 0
  /\ scrollOffset' = IF scrollOffset >= 2 THEN scrollOffset - 2 ELSE 0
  /\ held' = TRUE
  /\ pinned' = FALSE
  /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, replyAnchored, earlierState, contentHeight, replyTop,
                 viewportHeight, yankedOnTrace, jumpedToBottomOnLongReply,
                 lostAnchorOnPrepend, duplicateAutoLoad>>

UserScrollDown ==
  /\ scrollOffset < MaxScroll(contentHeight)
  /\ LET next == MaxScroll(contentHeight) IN
       /\ scrollOffset' = next
       /\ held' = FALSE
       /\ pinned' = TRUE
       /\ traceClicked' = FALSE
       /\ UNCHANGED <<mode, replyAnchored, earlierState, contentHeight, replyTop,
                      viewportHeight, yankedOnTrace, jumpedToBottomOnLongReply,
                      lostAnchorOnPrepend, duplicateAutoLoad>>

AutoLoadStart ==
  /\ scrollOffset <= TopThreshold
  /\ IF Mut = "autoLoadDuplicateRequest"
       THEN /\ duplicateAutoLoad' = (duplicateAutoLoad \/ earlierState \in {"loading", "error"})
            /\ earlierState' = "loading"
       ELSE /\ earlierState = "idle"
            /\ earlierState' = "loading"
            /\ UNCHANGED duplicateAutoLoad
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, scrollOffset, contentHeight,
                 replyTop, viewportHeight, traceClicked, yankedOnTrace,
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
                 traceClicked, yankedOnTrace, jumpedToBottomOnLongReply,
                 duplicateAutoLoad>>

AutoLoadFail ==
  /\ earlierState = "loading"
  /\ earlierState' = "error"
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, scrollOffset, contentHeight,
                 replyTop, viewportHeight, traceClicked, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend, duplicateAutoLoad>>

AutoLoadRetry ==
  /\ earlierState = "error"
  /\ earlierState' = "loading"
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, scrollOffset, contentHeight,
                 replyTop, viewportHeight, traceClicked, yankedOnTrace,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend, duplicateAutoLoad>>

TraceToggle ==
  /\ contentHeight + 1 <= MaxH
  /\ contentHeight' = contentHeight + 1
  /\ traceClicked' = TRUE
  /\ IF Mut = "yankOnTraceToggle"
       THEN /\ scrollOffset' = MaxScroll(contentHeight + 1)
            /\ yankedOnTrace' = (yankedOnTrace \/ scrollOffset < MaxScroll(contentHeight + 1))
            /\ UNCHANGED <<pinned, held>>
       ELSE /\ held' = TRUE
            /\ pinned' = FALSE
            /\ scrollOffset' = scrollOffset
            /\ UNCHANGED yankedOnTrace
  /\ UNCHANGED <<mode, replyAnchored, earlierState, replyTop, viewportHeight,
                 jumpedToBottomOnLongReply, lostAnchorOnPrepend, duplicateAutoLoad>>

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
  /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, pinned, held, earlierState, viewportHeight,
                 yankedOnTrace, jumpedToBottomOnLongReply,
                 lostAnchorOnPrepend, duplicateAutoLoad>>

StreamReplyGrow ==
  /\ replyAnchored
  /\ contentHeight + 2 <= MaxH
  /\ pinned /\ ~held
  /\ LET newH == contentHeight + 2 IN
       /\ contentHeight' = newH
       /\ IF mode = "bottom"
            THEN /\ scrollOffset' = MaxScroll(newH)
                 /\ UNCHANGED jumpedToBottomOnLongReply
            ELSE IF Mut = "jumpToBottomOnLongReply"
                   THEN /\ scrollOffset' = MaxScroll(newH)
                        /\ jumpedToBottomOnLongReply' =
                             (jumpedToBottomOnLongReply \/ MaxScroll(newH) > ReplyTarget(replyTop, newH))
                   ELSE /\ scrollOffset' = ReplyTarget(replyTop, newH)
                        /\ UNCHANGED jumpedToBottomOnLongReply
  /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, pinned, held, replyAnchored, earlierState, replyTop,
                 viewportHeight, yankedOnTrace, lostAnchorOnPrepend, duplicateAutoLoad>>

SendMessage ==
  /\ contentHeight + 1 <= MaxH
  /\ LET newH == contentHeight + 1 IN
       /\ contentHeight' = newH
       /\ pinned' = TRUE
       /\ held' = FALSE
       /\ replyAnchored' = FALSE
       /\ scrollOffset' = MaxScroll(newH)
       /\ traceClicked' = FALSE
  /\ UNCHANGED <<mode, earlierState, replyTop, viewportHeight,
                 yankedOnTrace, jumpedToBottomOnLongReply,
                 lostAnchorOnPrepend, duplicateAutoLoad>>

Next ==
  \/ UserScrollUp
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

InvTraceToggleHoldsScroll == ~yankedOnTrace
InvTopOfReplyHoldsTop == ~jumpedToBottomOnLongReply
InvPrependPreservesAnchor == ~lostAnchorOnPrepend
InvNoDuplicateAutoLoad == ~duplicateAutoLoad
====
