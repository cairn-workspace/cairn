---- MODULE SingleWriterOrthogonalState ----
EXTENDS Naturals

\* Models single-writer optimistic-lock transitions for todo.phase and
\* session.status together with their orthogonal UI projection
\* (Execution, BlockedBy, Archived).
\*
\* Mut selects "none" or a negative control:
\*   - "skipVersionCas": breaks NoStaleVersionOverwrite by allowing a writer
\*     with a stale version snapshot to commit a phase transition.
\*   - "blockedWhileDone": breaks BlockedImpliesPaused by leaking a non-none
\*     blockedBy reason after execution reaches "done".
\*   - "bypassZeroDiffGuard": breaks ZeroDiffNeverAutoDone by allowing a
\*     zero-diff worker turn end to auto-transition directly into "done".

CONSTANT Mut

VARIABLES
  phase,
  sessionStatus,
  ver,
  staleSnapshotVer,
  hasChanges,
  ownerCompleted,
  staleOverwriteHappened,
  execution,
  blockedBy,
  archived

vars == <<phase, sessionStatus, ver, staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened, execution, blockedBy, archived>>

Phases == {"todo", "queued", "building", "confirm", "waiting_merge", "done", "failed", "stopped", "closed"}
SessionStatuses == {"opening", "active", "waiting_approval", "parked_offline", "completed", "failed", "interrupted"}
Executions == {"idle", "queued", "running", "paused", "done", "failed", "stopped"}
BlockedReasons == {"none", "confirm", "merge", "approval", "offline"}

ProjectExec(p, s) ==
  IF p = "todo" THEN "idle"
  ELSE IF p = "queued" THEN IF s \in {"waiting_approval", "parked_offline"} THEN "paused" ELSE "queued"
  ELSE IF p = "building" THEN IF s \in {"waiting_approval", "parked_offline"} THEN "paused" ELSE "running"
  ELSE IF p \in {"confirm", "waiting_merge"} THEN "paused"
  ELSE IF p = "done" THEN "done"
  ELSE IF p = "failed" THEN "failed"
  ELSE "stopped"

ProjectBlocked(p, s) ==
  IF p \in {"done", "failed", "stopped", "closed", "todo"} THEN
    IF Mut = "blockedWhileDone" /\ p = "done" THEN "confirm" ELSE "none"
  ELSE IF p = "confirm" THEN "confirm"
  ELSE IF p = "waiting_merge" THEN "merge"
  ELSE IF s = "waiting_approval" THEN "approval"
  ELSE IF s = "parked_offline" THEN "offline"
  ELSE "none"

ProjectArchived(p) == p = "closed"

TypeOK ==
  /\ phase \in Phases
  /\ sessionStatus \in SessionStatuses
  /\ ver \in 1..5
  /\ staleSnapshotVer \in 0..5
  /\ hasChanges \in BOOLEAN
  /\ ownerCompleted \in BOOLEAN
  /\ staleOverwriteHappened \in BOOLEAN
  /\ execution \in Executions
  /\ blockedBy \in BlockedReasons
  /\ archived \in BOOLEAN

Init ==
  /\ phase = "todo"
  /\ sessionStatus = "opening"
  /\ ver = 1
  /\ staleSnapshotVer = 0
  /\ hasChanges \in BOOLEAN
  /\ ownerCompleted = FALSE
  /\ staleOverwriteHappened = FALSE
  /\ execution = "idle"
  /\ blockedBy = "none"
  /\ archived = FALSE

SyncProjection(p, s) ==
  /\ execution' = ProjectExec(p, s)
  /\ blockedBy' = ProjectBlocked(p, s)
  /\ archived' = ProjectArchived(p)

StartQueue ==
  /\ phase = "todo" /\ ver < 5
  /\ phase' = "queued" /\ sessionStatus' = "opening"
  /\ ver' = ver + 1 /\ staleSnapshotVer' = ver
  /\ SyncProjection("queued", "opening")
  /\ UNCHANGED <<hasChanges, ownerCompleted, staleOverwriteHappened>>

StartBuild ==
  /\ phase = "queued" /\ ver < 5
  /\ phase' = "building" /\ sessionStatus' = "active"
  /\ ver' = ver + 1
  /\ SyncProjection("building", "active")
  /\ UNCHANGED <<staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened>>

SessionPause(s) ==
  /\ phase = "building" /\ sessionStatus = "active"
  /\ s \in {"waiting_approval", "parked_offline"}
  /\ sessionStatus' = s
  /\ SyncProjection(phase, s)
  /\ UNCHANGED <<phase, ver, staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened>>

SessionResume ==
  /\ phase = "building" /\ sessionStatus \in {"waiting_approval", "parked_offline"}
  /\ sessionStatus' = "active"
  /\ SyncProjection(phase, "active")
  /\ UNCHANGED <<phase, ver, staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened>>

WorkerFinishZeroDiff ==
  /\ phase = "building" /\ ~hasChanges /\ ver < 5
  /\ IF Mut = "bypassZeroDiffGuard"
     THEN phase' = "done" /\ sessionStatus' = "completed" /\ SyncProjection("done", "completed")
     ELSE phase' = "confirm" /\ sessionStatus' = "completed" /\ SyncProjection("confirm", "completed")
  /\ ver' = ver + 1
  /\ UNCHANGED <<staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened>>

WorkerFinishWithDiff ==
  /\ phase = "building" /\ hasChanges /\ ver < 5
  /\ phase' = "waiting_merge" /\ sessionStatus' = "completed" /\ ver' = ver + 1
  /\ SyncProjection("waiting_merge", "completed")
  /\ UNCHANGED <<staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened>>

OwnerComplete ==
  /\ phase \in {"confirm", "waiting_merge"} /\ ver < 5
  /\ phase' = "done" /\ ownerCompleted' = TRUE /\ ver' = ver + 1
  /\ SyncProjection("done", sessionStatus)
  /\ UNCHANGED <<sessionStatus, staleSnapshotVer, hasChanges, staleOverwriteHappened>>

StopBuild ==
  /\ phase \in {"queued", "building"} /\ ver < 5
  /\ phase' = "stopped" /\ sessionStatus' = "interrupted" /\ ver' = ver + 1
  /\ SyncProjection("stopped", "interrupted")
  /\ UNCHANGED <<staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened>>

ArchiveTask ==
  /\ phase \in {"todo", "done", "failed", "stopped"} /\ ver < 5
  /\ phase' = "closed" /\ ver' = ver + 1
  /\ IF Mut = "archiveKeepsActiveExec"
     THEN /\ execution' = execution /\ blockedBy' = "none" /\ archived' = TRUE
     ELSE SyncProjection("closed", sessionStatus)
  /\ UNCHANGED <<sessionStatus, staleSnapshotVer, hasChanges, ownerCompleted, staleOverwriteHappened>>

StaleWriterAttempt ==
  /\ staleSnapshotVer > 0 /\ staleSnapshotVer < ver /\ ver < 5
  /\ IF Mut = "skipVersionCas"
     THEN phase' = "failed" /\ ver' = ver + 1 /\ staleOverwriteHappened' = TRUE /\ SyncProjection("failed", sessionStatus) /\ UNCHANGED <<sessionStatus, staleSnapshotVer, hasChanges, ownerCompleted>>
     ELSE UNCHANGED vars

Stutter == UNCHANGED vars

Next ==
  \/ StartQueue \/ StartBuild \/ (\E s \in {"waiting_approval", "parked_offline"} : SessionPause(s))
  \/ SessionResume \/ WorkerFinishZeroDiff \/ WorkerFinishWithDiff \/ OwnerComplete
  \/ StopBuild \/ ArchiveTask \/ StaleWriterAttempt \/ Stutter

Spec == Init /\ [][Next]_vars

NoStaleVersionOverwrite == ~staleOverwriteHappened
BlockedImpliesPaused == blockedBy # "none" => execution = "paused"
ArchivedImpliesTerminal == archived => (execution = "stopped" /\ blockedBy = "none")
ZeroDiffNeverAutoDone == (phase = "done" /\ ~hasChanges) => ownerCompleted
====
