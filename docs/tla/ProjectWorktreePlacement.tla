---- MODULE ProjectWorktreePlacement ----
\* Formal placement & boundary model for Cairn OAR worker dispatch
\* (apps/server/src/services/oar-worker-dispatch.ts + apps/daemon/src/machine-oar-runner.ts).
\* Paseo reference: getpaseo/paseo@e1fe6d020fbc4176fcebe05dcebcc4888aea8943

EXTENDS Integers

VARIABLES
  projectKind,
  hasPreDispatchAttachments,
  dispatched,
  placement,
  landingMode,
  workspacesDirForbidden

vars == <<projectKind, hasPreDispatchAttachments, dispatched, placement, landingMode, workspacesDirForbidden>>

Init ==
  /\ projectKind \in {"none", "local", "github", "github_unusable"}
  /\ hasPreDispatchAttachments \in BOOLEAN
  /\ dispatched = FALSE
  /\ placement = "unset"
  /\ landingMode \in {"branch", "main"}
  /\ workspacesDirForbidden = FALSE

Dispatch ==
  /\ ~dispatched
  /\ IF projectKind = "github_unusable"
       THEN /\ dispatched' = TRUE
            /\ placement' = "refused"
            /\ workspacesDirForbidden' = FALSE
       ELSE IF projectKind \in {"local", "github"}
       THEN /\ dispatched' = TRUE
            /\ placement' = "repo_worktree"
            /\ workspacesDirForbidden' = TRUE
       ELSE /\ dispatched' = TRUE
            /\ placement' = "scratch"
            /\ workspacesDirForbidden' = TRUE
  /\ UNCHANGED <<projectKind, hasPreDispatchAttachments, landingMode>>

FollowupSteer ==
  /\ dispatched
  /\ placement \in {"repo_worktree", "scratch"}
  /\ UNCHANGED vars

Next == Dispatch \/ FollowupSteer

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ projectKind \in {"none", "local", "github", "github_unusable"}
  /\ hasPreDispatchAttachments \in BOOLEAN
  /\ dispatched \in BOOLEAN
  /\ placement \in {"unset", "repo_worktree", "scratch", "refused"}
  /\ landingMode \in {"branch", "main"}
  /\ workspacesDirForbidden \in BOOLEAN

RepoProjectNeverDroppedIntoScratch ==
  (dispatched /\ projectKind \in {"local", "github"}) => (placement = "repo_worktree")

UnusableRepoAlwaysRefused ==
  (dispatched /\ projectKind = "github_unusable") => (placement = "refused")

EveryExecutedSessionForbidsWorkspacesRoot ==
  (placement \in {"repo_worktree", "scratch"}) => workspacesDirForbidden
====
