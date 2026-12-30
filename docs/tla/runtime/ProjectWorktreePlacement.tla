---- MODULE ProjectWorktreePlacement ----
\* Formal placement model for Cairn OAR worker dispatch
\* (apps/server/src/services/oar-worker-dispatch.ts + apps/daemon/src/machine-oar-runner.ts).

EXTENDS Integers

VARIABLES
  projectKind,
  hasPreDispatchAttachments,
  dispatched,
  placement,
  landingMode

vars == <<projectKind, hasPreDispatchAttachments, dispatched, placement, landingMode>>

Init ==
  /\ projectKind \in {"none", "local", "github", "github_unusable"}
  /\ hasPreDispatchAttachments \in BOOLEAN
  /\ dispatched = FALSE
  /\ placement = "unset"
  /\ landingMode \in {"branch", "main"}

Dispatch ==
  /\ ~dispatched
  /\ IF projectKind = "github_unusable"
       THEN /\ dispatched' = TRUE
            /\ placement' = "refused"
       ELSE IF projectKind \in {"local", "github"}
       THEN /\ dispatched' = TRUE
            /\ placement' = "repo_worktree"
       ELSE /\ dispatched' = TRUE
            /\ placement' = "scratch"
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

RepoProjectNeverDroppedIntoScratch ==
  (dispatched /\ projectKind \in {"local", "github"}) => (placement = "repo_worktree")

UnusableRepoAlwaysRefused ==
  (dispatched /\ projectKind = "github_unusable") => (placement = "refused")

DispatchMutDropRepoToScratch ==
  /\ ~dispatched
  /\ IF projectKind = "github_unusable"
       THEN /\ dispatched' = TRUE /\ placement' = "refused"
       ELSE IF projectKind \in {"local", "github"} /\ ~hasPreDispatchAttachments
       THEN /\ dispatched' = TRUE /\ placement' = "repo_worktree"
       ELSE /\ dispatched' = TRUE /\ placement' = "scratch"
  /\ UNCHANGED <<projectKind, hasPreDispatchAttachments, landingMode>>

DispatchMutAllowUnusableRepo ==
  /\ ~dispatched
  /\ IF projectKind \in {"local", "github"}
       THEN /\ dispatched' = TRUE /\ placement' = "repo_worktree"
       ELSE /\ dispatched' = TRUE /\ placement' = "scratch"
  /\ UNCHANGED <<projectKind, hasPreDispatchAttachments, landingMode>>

SpecMutDropRepoToScratch == Init /\ [][DispatchMutDropRepoToScratch \/ FollowupSteer]_vars
SpecMutAllowUnusableRepo == Init /\ [][DispatchMutAllowUnusableRepo \/ FollowupSteer]_vars

====
