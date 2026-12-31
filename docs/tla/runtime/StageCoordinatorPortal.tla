---- MODULE StageCoordinatorPortal ----
EXTENDS Naturals

\* Models the Stage Coordinator Portal smart dock state machine:
\*   - Pin guards keep the dock expanded while the user or Coordinator is active.
\*   - Escape resolves layers in strict LIFO order:
\*     popover -> tail -> input focus -> annotate -> stage passthrough.
\*   - No manual collapse button exists; compact mode is only reachable when
\*     active and no pin guard holds.
\*
\* Mut selects "none" or a negative control:
\*   - "retract_while_typing": ScrollDown ignores inputFocused / hasDraft,
\*     breaking PinGuardPreventsRetract.
\*   - "esc_skips_popover": PressEscape closes tailOpen while popoverOpen is
\*     still open, breaking EscStrictLifo.
\*   - "hover_expands_click_only": HoverDock expands a click-only compact
\*     surface (e.g. MediaViewer), breaking ClickOnlyNeverHoverExpands.

CONSTANT Mut

VARIABLES
  active,
  dock,
  expandOnHover,
  hoverExpandedClickOnly,
  tailOpen,
  popoverOpen,
  inputFocused,
  hasDraft,
  annotating,
  running,
  needsYou,
  hovering,
  upAccum,
  unread,
  lastEscLayer

vars == <<
  active,
  dock,
  expandOnHover,
  hoverExpandedClickOnly,
  tailOpen,
  popoverOpen,
  inputFocused,
  hasDraft,
  annotating,
  running,
  needsYou,
  hovering,
  upAccum,
  unread,
  lastEscLayer
>>

DockModes == {"full", "compact"}
EscLayers == {"none", "popover", "tail", "input", "annotate", "stage"}

PinGuard ==
  \/ inputFocused
  \/ hasDraft
  \/ popoverOpen
  \/ hovering
  \/ tailOpen
  \/ annotating
  \/ running
  \/ needsYou

TypeOK ==
  /\ active \in BOOLEAN
  /\ dock \in DockModes
  /\ expandOnHover \in BOOLEAN
  /\ hoverExpandedClickOnly \in BOOLEAN
  /\ tailOpen \in BOOLEAN
  /\ popoverOpen \in BOOLEAN
  /\ inputFocused \in BOOLEAN
  /\ hasDraft \in BOOLEAN
  /\ annotating \in BOOLEAN
  /\ running \in BOOLEAN
  /\ needsYou \in BOOLEAN
  /\ hovering \in BOOLEAN
  /\ upAccum \in 0..3
  /\ unread \in BOOLEAN
  /\ lastEscLayer \in EscLayers

Init ==
  /\ active = FALSE
  /\ dock = "full"
  /\ expandOnHover = TRUE
  /\ hoverExpandedClickOnly = FALSE
  /\ tailOpen = FALSE
  /\ popoverOpen = FALSE
  /\ inputFocused = FALSE
  /\ hasDraft = FALSE
  /\ annotating = FALSE
  /\ running = FALSE
  /\ needsYou = FALSE
  /\ hovering = FALSE
  /\ upAccum = 0
  /\ unread = FALSE
  /\ lastEscLayer = "none"

EnterStage ==
  /\ ~active
  /\ \E initialDock \in DockModes, canHoverExpand \in BOOLEAN :
       /\ (~canHoverExpand => initialDock = "compact")
       /\ active' = TRUE
       /\ expandOnHover' = canHoverExpand
       /\ hoverExpandedClickOnly' = FALSE
       /\ dock' = IF PinGuard THEN "full" ELSE initialDock
       /\ upAccum' = 0
       /\ lastEscLayer' = "none"
       /\ UNCHANGED <<tailOpen, popoverOpen, inputFocused, hasDraft, annotating, running, needsYou, hovering, unread>>

LeaveStage ==
  /\ active
  /\ active' = FALSE
  /\ dock' = IF Mut = "leave_keeps_compact" THEN dock ELSE "full"
  /\ expandOnHover' = TRUE
  /\ hoverExpandedClickOnly' = FALSE
  /\ tailOpen' = IF Mut = "leave_keeps_tail" THEN tailOpen ELSE FALSE
  /\ popoverOpen' = FALSE
  /\ inputFocused' = FALSE
  /\ hovering' = FALSE
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<hasDraft, annotating, running, needsYou, unread>>

ScrollDown ==
  /\ active
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ IF Mut = "retract_while_typing" /\ (inputFocused \/ hasDraft) THEN
       /\ dock' = "compact"
       /\ tailOpen' = tailOpen
       /\ popoverOpen' = popoverOpen
     ELSE IF ~PinGuard THEN
       /\ dock' = "compact"
       /\ tailOpen' = FALSE
       /\ popoverOpen' = FALSE
     ELSE
       /\ dock' = dock
       /\ tailOpen' = IF popoverOpen THEN tailOpen ELSE FALSE
       /\ popoverOpen' = popoverOpen
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, inputFocused, hasDraft, annotating, running, needsYou, hovering, unread>>

ScrollUp ==
  /\ active
  /\ lastEscLayer' = "none"
  /\ IF dock = "compact" THEN
       IF upAccum >= 2 THEN
         /\ dock' = "full"
         /\ upAccum' = 0
       ELSE
         /\ dock' = "compact"
         /\ upAccum' = upAccum + 1
     ELSE
       /\ dock' = dock
       /\ upAccum' = 0
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, running, needsYou, hovering, unread>>

ReachBottom ==
  /\ active
  /\ dock' = "full"
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, running, needsYou, hovering, unread>>

HoverDock ==
  /\ active
  /\ lastEscLayer' = "none"
  /\ IF ~expandOnHover /\ dock = "compact" THEN
       IF Mut = "hover_expands_click_only" THEN
         /\ hovering' = TRUE
         /\ dock' = "full"
         /\ hoverExpandedClickOnly' = TRUE
         /\ upAccum' = 0
       ELSE
         /\ hovering' = hovering
         /\ dock' = dock
         /\ hoverExpandedClickOnly' = hoverExpandedClickOnly
         /\ upAccum' = upAccum
     ELSE
       /\ hovering' = TRUE
       /\ dock' = "full"
       /\ hoverExpandedClickOnly' = hoverExpandedClickOnly
       /\ upAccum' = 0
  /\ UNCHANGED <<active, expandOnHover, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, running, needsYou, unread>>

LeaveDock ==
  /\ active
  /\ hovering' = FALSE
  /\ dock' = IF ~(inputFocused \/ hasDraft \/ popoverOpen \/ tailOpen \/ annotating \/ running \/ needsYou) THEN "compact" ELSE dock
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, running, needsYou, unread>>

ClickCompact ==
  /\ active
  /\ dock = "compact"
  /\ dock' = "full"
  /\ inputFocused' = TRUE
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, hasDraft, annotating, running, needsYou, hovering, unread>>

FocusInput ==
  /\ active
  /\ inputFocused' = TRUE
  /\ dock' = "full"
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, hasDraft, annotating, running, needsYou, hovering, unread>>

BlurInput ==
  /\ active
  /\ inputFocused
  /\ inputFocused' = FALSE
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, dock, tailOpen, popoverOpen, hasDraft, annotating, running, needsYou, hovering, upAccum, unread>>

EditDraft ==
  /\ hasDraft' = TRUE
  /\ dock' = IF active THEN "full" ELSE dock
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, annotating, running, needsYou, hovering, unread>>

ClearDraft ==
  /\ hasDraft
  /\ hasDraft' = FALSE
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, dock, tailOpen, popoverOpen, inputFocused, annotating, running, needsYou, hovering, upAccum, unread>>

OpenPopover ==
  /\ active
  /\ popoverOpen' = TRUE
  /\ dock' = "full"
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, inputFocused, hasDraft, annotating, running, needsYou, hovering, unread>>

ClosePopover ==
  /\ active
  /\ popoverOpen
  /\ popoverOpen' = FALSE
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, dock, tailOpen, inputFocused, hasDraft, annotating, running, needsYou, hovering, upAccum, unread>>

ToggleTail ==
  /\ active
  /\ tailOpen' = ~tailOpen
  /\ dock' = "full"
  /\ unread' = IF ~tailOpen THEN FALSE ELSE unread
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, popoverOpen, inputFocused, hasDraft, annotating, running, needsYou, hovering>>

CanvasPress ==
  /\ active
  /\ lastEscLayer' = "none"
  /\ IF popoverOpen THEN
       /\ popoverOpen' = FALSE
       /\ tailOpen' = tailOpen
       /\ inputFocused' = inputFocused
       /\ hovering' = hovering
       /\ dock' = dock
       /\ upAccum' = upAccum
     ELSE
       /\ popoverOpen' = FALSE
       /\ tailOpen' = FALSE
       /\ inputFocused' = FALSE
       /\ hovering' = FALSE
       /\ dock' = IF ~expandOnHover /\ ~(hasDraft \/ annotating \/ running \/ needsYou) THEN "compact" ELSE dock
       /\ upAccum' = IF ~expandOnHover /\ ~(hasDraft \/ annotating \/ running \/ needsYou) THEN 0 ELSE upAccum
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, hasDraft, annotating, running, needsYou, unread>>

ToggleAnnotate ==
  /\ active
  /\ annotating' = ~annotating
  /\ dock' = IF ~annotating THEN "full" ELSE dock
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, hasDraft, running, needsYou, hovering, unread>>

StartRun ==
  /\ running' = TRUE
  /\ dock' = IF active THEN "full" ELSE dock
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, needsYou, hovering, unread>>

FinishRunWithReply ==
  /\ running
  /\ running' = FALSE
  /\ unread' = IF ~tailOpen THEN TRUE ELSE FALSE
  /\ dock' = IF active THEN "full" ELSE dock
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, needsYou, hovering>>

TriggerNeedsYou ==
  /\ needsYou' = TRUE
  /\ dock' = IF active THEN "full" ELSE dock
  /\ upAccum' = 0
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, running, hovering, unread>>

ResolveNeedsYou ==
  /\ needsYou
  /\ needsYou' = FALSE
  /\ lastEscLayer' = "none"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, dock, tailOpen, popoverOpen, inputFocused, hasDraft, annotating, running, hovering, upAccum, unread>>

PressEscape ==
  /\ active
  /\ IF Mut = "esc_skips_popover" /\ popoverOpen /\ tailOpen THEN
       /\ tailOpen' = FALSE
       /\ popoverOpen' = TRUE
       /\ inputFocused' = inputFocused
       /\ annotating' = annotating
       /\ hovering' = hovering
       /\ dock' = dock
       /\ upAccum' = upAccum
       /\ lastEscLayer' = "tail"
     ELSE IF popoverOpen THEN
       /\ popoverOpen' = FALSE
       /\ tailOpen' = tailOpen
       /\ inputFocused' = inputFocused
       /\ annotating' = annotating
       /\ hovering' = hovering
       /\ dock' = dock
       /\ upAccum' = upAccum
       /\ lastEscLayer' = "popover"
     ELSE IF tailOpen THEN
       /\ popoverOpen' = FALSE
       /\ tailOpen' = FALSE
       /\ inputFocused' = inputFocused
       /\ annotating' = annotating
       /\ hovering' = hovering
       /\ dock' = dock
       /\ upAccum' = upAccum
       /\ lastEscLayer' = "tail"
     ELSE IF inputFocused THEN
       /\ popoverOpen' = FALSE
       /\ tailOpen' = FALSE
       /\ inputFocused' = FALSE
       /\ annotating' = annotating
       /\ hovering' = FALSE
       /\ dock' = IF ~expandOnHover /\ ~(hasDraft \/ annotating \/ running \/ needsYou) THEN "compact" ELSE dock
       /\ upAccum' = IF ~expandOnHover /\ ~(hasDraft \/ annotating \/ running \/ needsYou) THEN 0 ELSE upAccum
       /\ lastEscLayer' = "input"
     ELSE IF annotating THEN
       /\ popoverOpen' = FALSE
       /\ tailOpen' = FALSE
       /\ inputFocused' = FALSE
       /\ annotating' = FALSE
       /\ hovering' = hovering
       /\ dock' = dock
       /\ upAccum' = upAccum
       /\ lastEscLayer' = "annotate"
     ELSE
       /\ popoverOpen' = FALSE
       /\ tailOpen' = FALSE
       /\ inputFocused' = FALSE
       /\ annotating' = FALSE
       /\ hovering' = hovering
       /\ dock' = dock
       /\ upAccum' = upAccum
       /\ lastEscLayer' = "stage"
  /\ UNCHANGED <<active, expandOnHover, hoverExpandedClickOnly, hasDraft, running, needsYou, unread>>

Next ==
  \/ EnterStage
  \/ LeaveStage
  \/ ScrollDown
  \/ ScrollUp
  \/ ReachBottom
  \/ HoverDock
  \/ LeaveDock
  \/ ClickCompact
  \/ FocusInput
  \/ BlurInput
  \/ EditDraft
  \/ ClearDraft
  \/ OpenPopover
  \/ ClosePopover
  \/ ToggleTail
  \/ CanvasPress
  \/ ToggleAnnotate
  \/ StartRun
  \/ FinishRunWithReply
  \/ TriggerNeedsYou
  \/ ResolveNeedsYou
  \/ PressEscape

Spec == Init /\ [][Next]_vars

PinGuardPreventsRetract ==
  (active /\ PinGuard) => dock = "full"

EscStrictLifo ==
  /\ (lastEscLayer = "tail" => ~popoverOpen)
  /\ (lastEscLayer = "input" => ~popoverOpen /\ ~tailOpen)
  /\ (lastEscLayer = "annotate" => ~popoverOpen /\ ~tailOpen /\ ~inputFocused)
  /\ (lastEscLayer = "stage" => ~popoverOpen /\ ~tailOpen /\ ~inputFocused /\ ~annotating)

TailRequiresActive ==
  ~active => (~tailOpen /\ ~popoverOpen)

NoManualCollapseInvariant ==
  dock = "compact" => (active /\ ~PinGuard)

ClickOnlyNeverHoverExpands ==
  ~hoverExpandedClickOnly

====
