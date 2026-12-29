---- MODULE StageCoordinatorPortal ----
(*
 * Formal model for StageCoordinatorPortal (Option A: bottom capsule + rising peek sheet).
 *
 * Models:
 *   - Stage entry/exit (rightExpanded non-chat tab or MediaViewer)
 *   - Unified bottom capsule with AnnotatedPage (never two overlapping bottom pills)
 *   - Default Coordinator routing with optional Worker target on worker-bound stages
 *   - Shared draft continuity across Stage <-> Split View transitions
 *   - Strict LIFO Escape stack: InlineNote -> Annotate -> Peek -> Compose -> Idle
 *
 * Mut negative controls:
 *   - "none": baseline specification (all invariants must hold)
 *   - "doubleBottomPill": AnnotatedPage shows standalone hint while Stage portal is active
 *   - "wrongWorkerDefault": non-worker stage leaves target stuck on "worker"
 *   - "dropDraftOnRestore": exiting Stage to Split View clears shared chief draft
 *   - "skipAnnotateEscape": pressing Esc while annotating collapses portal instead of exiting annotate
 *)
EXTENDS Naturals

CONSTANT Mut

VARIABLES
  stageActive,
  stageHasWorker,
  annotating,
  editingNote,
  portalMode,
  target,
  chiefDraftSaved,
  workerDraftSaved,
  pendingNotes,
  standaloneAnnotateHint,
  escapeViolation

vars == <<
  stageActive,
  stageHasWorker,
  annotating,
  editingNote,
  portalMode,
  target,
  chiefDraftSaved,
  workerDraftSaved,
  pendingNotes,
  standaloneAnnotateHint,
  escapeViolation
>>

Init ==
  /\ stageActive = FALSE
  /\ stageHasWorker = FALSE
  /\ annotating = FALSE
  /\ editingNote = FALSE
  /\ portalMode = "idle"
  /\ target = "coordinator"
  /\ chiefDraftSaved = FALSE
  /\ workerDraftSaved = FALSE
  /\ pendingNotes = 0
  /\ standaloneAnnotateHint = FALSE
  /\ escapeViolation = FALSE

EnterStage(hasWorker) ==
  /\ ~stageActive
  /\ stageActive' = TRUE
  /\ stageHasWorker' = hasWorker
  /\ target' = "coordinator"
  /\ portalMode' = "idle"
  /\ standaloneAnnotateHint' =
       IF annotating /\ ~editingNote /\ Mut = "doubleBottomPill"
       THEN TRUE
       ELSE FALSE
  /\ UNCHANGED <<annotating, editingNote, chiefDraftSaved, workerDraftSaved, pendingNotes, escapeViolation>>

SwitchStageSurface(hasWorker) ==
  /\ stageActive
  /\ stageHasWorker # hasWorker
  /\ stageHasWorker' = hasWorker
  /\ target' =
       IF ~hasWorker /\ Mut # "wrongWorkerDefault"
       THEN "coordinator"
       ELSE target
  /\ UNCHANGED <<stageActive, annotating, editingNote, portalMode, chiefDraftSaved, workerDraftSaved, pendingNotes, standaloneAnnotateHint, escapeViolation>>

ExitStageToSplit ==
  /\ stageActive
  /\ stageActive' = FALSE
  /\ stageHasWorker' = FALSE
  /\ portalMode' = "idle"
  /\ target' = "coordinator"
  /\ chiefDraftSaved' = IF Mut = "dropDraftOnRestore" THEN FALSE ELSE chiefDraftSaved
  /\ standaloneAnnotateHint' = (annotating /\ ~editingNote)
  /\ UNCHANGED <<annotating, editingNote, workerDraftSaved, pendingNotes, escapeViolation>>

OpenPortalCompose ==
  /\ stageActive
  /\ portalMode = "idle"
  /\ portalMode' = "compose"
  /\ UNCHANGED <<stageActive, stageHasWorker, annotating, editingNote, target, chiefDraftSaved, workerDraftSaved, pendingNotes, standaloneAnnotateHint, escapeViolation>>

TogglePortalPeek ==
  /\ stageActive
  /\ portalMode' = IF portalMode = "peek" THEN "compose" ELSE "peek"
  /\ UNCHANGED <<stageActive, stageHasWorker, annotating, editingNote, target, chiefDraftSaved, workerDraftSaved, pendingNotes, standaloneAnnotateHint, escapeViolation>>

SelectTarget(nextTarget) ==
  /\ stageActive
  /\ portalMode # "idle"
  /\ (nextTarget = "coordinator" \/ stageHasWorker)
  /\ target' = nextTarget
  /\ UNCHANGED <<stageActive, stageHasWorker, annotating, editingNote, portalMode, chiefDraftSaved, workerDraftSaved, pendingNotes, standaloneAnnotateHint, escapeViolation>>

TypeDraft ==
  /\ (stageActive /\ portalMode # "idle") \/ ~stageActive
  /\ IF target = "coordinator"
     THEN /\ chiefDraftSaved' = TRUE
          /\ UNCHANGED workerDraftSaved
     ELSE /\ workerDraftSaved' = TRUE
          /\ UNCHANGED chiefDraftSaved
  /\ UNCHANGED <<stageActive, stageHasWorker, annotating, editingNote, portalMode, target, pendingNotes, standaloneAnnotateHint, escapeViolation>>

StartAnnotate ==
  /\ ~annotating
  /\ annotating' = TRUE
  /\ editingNote' = FALSE
  /\ standaloneAnnotateHint' = IF stageActive /\ Mut # "doubleBottomPill" THEN FALSE ELSE TRUE
  /\ UNCHANGED <<stageActive, stageHasWorker, portalMode, target, chiefDraftSaved, workerDraftSaved, pendingNotes, escapeViolation>>

StartEditNote ==
  /\ annotating
  /\ ~editingNote
  /\ editingNote' = TRUE
  /\ standaloneAnnotateHint' = FALSE
  /\ UNCHANGED <<stageActive, stageHasWorker, annotating, portalMode, target, chiefDraftSaved, workerDraftSaved, pendingNotes, escapeViolation>>

SaveNote ==
  /\ editingNote
  /\ pendingNotes < 2
  /\ editingNote' = FALSE
  /\ pendingNotes' = pendingNotes + 1
  /\ standaloneAnnotateHint' = IF stageActive /\ Mut # "doubleBottomPill" THEN FALSE ELSE TRUE
  /\ UNCHANGED <<stageActive, stageHasWorker, annotating, portalMode, target, chiefDraftSaved, workerDraftSaved, escapeViolation>>

SendFromPortal ==
  /\ stageActive
  /\ portalMode # "idle"
  /\ (IF target = "coordinator" THEN chiefDraftSaved ELSE workerDraftSaved) \/ pendingNotes > 0
  /\ IF target = "coordinator"
     THEN /\ chiefDraftSaved' = FALSE
          /\ UNCHANGED workerDraftSaved
     ELSE /\ workerDraftSaved' = FALSE
          /\ UNCHANGED chiefDraftSaved
  /\ pendingNotes' = 0
  /\ annotating' = FALSE
  /\ editingNote' = FALSE
  /\ standaloneAnnotateHint' = FALSE
  /\ UNCHANGED <<stageActive, stageHasWorker, portalMode, target, escapeViolation>>

PressEscape ==
  IF editingNote THEN
    /\ editingNote' = FALSE
    /\ standaloneAnnotateHint' = IF stageActive /\ Mut # "doubleBottomPill" THEN FALSE ELSE TRUE
    /\ UNCHANGED <<stageActive, stageHasWorker, annotating, portalMode, target, chiefDraftSaved, workerDraftSaved, pendingNotes, escapeViolation>>
  ELSE IF annotating THEN
    IF Mut = "skipAnnotateEscape" /\ stageActive /\ portalMode # "idle" THEN
      /\ portalMode' = "idle"
      /\ escapeViolation' = TRUE
      /\ UNCHANGED <<stageActive, stageHasWorker, annotating, editingNote, target, chiefDraftSaved, workerDraftSaved, pendingNotes, standaloneAnnotateHint>>
    ELSE
      /\ annotating' = FALSE
      /\ standaloneAnnotateHint' = FALSE
      /\ UNCHANGED <<stageActive, stageHasWorker, editingNote, portalMode, target, chiefDraftSaved, workerDraftSaved, pendingNotes, escapeViolation>>
  ELSE IF stageActive /\ portalMode = "peek" THEN
    /\ portalMode' = "compose"
    /\ UNCHANGED <<stageActive, stageHasWorker, annotating, editingNote, target, chiefDraftSaved, workerDraftSaved, pendingNotes, standaloneAnnotateHint, escapeViolation>>
  ELSE IF stageActive /\ portalMode = "compose" THEN
    /\ portalMode' = "idle"
    /\ UNCHANGED <<stageActive, stageHasWorker, annotating, editingNote, target, chiefDraftSaved, workerDraftSaved, pendingNotes, standaloneAnnotateHint, escapeViolation>>
  ELSE
    UNCHANGED vars

Next ==
  \/ EnterStage(FALSE)
  \/ EnterStage(TRUE)
  \/ SwitchStageSurface(FALSE)
  \/ SwitchStageSurface(TRUE)
  \/ ExitStageToSplit
  \/ OpenPortalCompose
  \/ TogglePortalPeek
  \/ SelectTarget("coordinator")
  \/ SelectTarget("worker")
  \/ TypeDraft
  \/ StartAnnotate
  \/ StartEditNote
  \/ SaveNote
  \/ SendFromPortal
  \/ PressEscape

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ stageActive \in BOOLEAN
  /\ stageHasWorker \in BOOLEAN
  /\ annotating \in BOOLEAN
  /\ editingNote \in BOOLEAN
  /\ portalMode \in {"idle", "compose", "peek"}
  /\ target \in {"coordinator", "worker"}
  /\ chiefDraftSaved \in BOOLEAN
  /\ workerDraftSaved \in BOOLEAN
  /\ pendingNotes \in 0..2
  /\ standaloneAnnotateHint \in BOOLEAN
  /\ escapeViolation \in BOOLEAN

NoDoubleBottomPill ==
  ~(stageActive /\ standaloneAnnotateHint)

WorkerTargetRequiresWorkerStage ==
  target = "worker" => (stageActive /\ stageHasWorker)

PortalInactiveImpliesIdle ==
  ~stageActive => portalMode = "idle"

EscapeLifoRespected ==
  ~escapeViolation

DraftPreservedOnRestore ==
  [][(stageActive /\ ~stageActive' /\ chiefDraftSaved) => chiefDraftSaved']_vars
====
