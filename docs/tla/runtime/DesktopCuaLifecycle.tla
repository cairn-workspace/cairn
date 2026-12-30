---- MODULE DesktopCuaLifecycle ----
\* Formal lifecycle model for Cairn's cua-driver installation, macOS TCC preservation,
\* Linux auto-provisioning, and server presence reconciliation
\* (apps/daemon/src/desktop/desktop-stream.ts + machine-oar-runner.ts).

\* Negative controls (Mut): "overwritePinnedMac", "skipReconcileAfterFail", "readyWithoutMacTcc".

EXTENDS Integers

CONSTANT Mut

VARIABLES
  platform,
  displayLive,
  installedVersion,
  tccGranted,
  runnerPhase,
  serverDbReason,
  overwriteCount,
  pendingReconcile

vars == <<platform, displayLive, installedVersion, tccGranted, runnerPhase, serverDbReason, overwriteCount, pendingReconcile>>

LocalReason ==
  IF runnerPhase = "installing" THEN "installing"
  ELSE IF runnerPhase = "failed" THEN "install-failed"
  ELSE IF installedVersion = "none" THEN "not-installed"
  ELSE IF platform = "darwin" /\ ~tccGranted /\ Mut # "readyWithoutMacTcc" THEN "needs-permission"
  ELSE IF platform = "linux" /\ ~displayLive THEN "not-installed"
  ELSE "ready"

Init ==
  /\ platform \in {"linux", "darwin"}
  /\ displayLive \in BOOLEAN
  /\ installedVersion \in {"none", "old", "pinned"}
  /\ tccGranted \in BOOLEAN
  /\ runnerPhase = "idle"
  /\ serverDbReason = LocalReason
  /\ overwriteCount = 0
  /\ pendingReconcile = FALSE

LinuxBootAutoProvision ==
  /\ platform = "linux"
  /\ displayLive = TRUE
  /\ installedVersion = "none"
  /\ runnerPhase = "idle"
  /\ runnerPhase' = "installing"
  /\ serverDbReason' = "installing"
  /\ pendingReconcile' = TRUE
  /\ UNCHANGED <<platform, displayLive, installedVersion, tccGranted, overwriteCount>>

OwnerClickInstall ==
  /\ runnerPhase # "installing"
  /\ serverDbReason' = "installing"
  /\ IF platform = "darwin" /\ installedVersion = "pinned" /\ Mut # "overwritePinnedMac"
       THEN /\ runnerPhase' = "idle"
            /\ pendingReconcile' = TRUE
       ELSE /\ runnerPhase' = "installing"
            /\ pendingReconcile' = TRUE
  /\ UNCHANGED <<platform, displayLive, installedVersion, tccGranted, overwriteCount>>

FinishInstallDownload ==
  /\ runnerPhase = "installing"
  /\ ~(platform = "darwin" /\ installedVersion = "pinned")
  /\ installedVersion' = "pinned"
  /\ runnerPhase' = "idle"
  /\ pendingReconcile' = TRUE
  /\ overwriteCount' = IF overwriteCount < 2 THEN overwriteCount + 1 ELSE 2
  /\ UNCHANGED <<platform, displayLive, tccGranted, serverDbReason>>

FinishInstallFail ==
  /\ runnerPhase = "installing"
  /\ runnerPhase' = "failed"
  /\ pendingReconcile' = IF Mut = "skipReconcileAfterFail" THEN FALSE ELSE TRUE
  /\ UNCHANGED <<platform, displayLive, installedVersion, tccGranted, serverDbReason, overwriteCount>>

SendPresenceReconcile ==
  /\ pendingReconcile = TRUE
  /\ runnerPhase # "installing"
  /\ serverDbReason' = LocalReason
  /\ pendingReconcile' = FALSE
  /\ UNCHANGED <<platform, displayLive, installedVersion, tccGranted, runnerPhase, overwriteCount>>

GrantMacTcc ==
  /\ platform = "darwin"
  /\ installedVersion = "pinned"
  /\ ~tccGranted
  /\ tccGranted' = TRUE
  /\ pendingReconcile' = TRUE
  /\ UNCHANGED <<platform, displayLive, installedVersion, runnerPhase, serverDbReason, overwriteCount>>

Next ==
  \/ LinuxBootAutoProvision
  \/ OwnerClickInstall
  \/ FinishInstallDownload
  \/ FinishInstallFail
  \/ SendPresenceReconcile
  \/ GrantMacTcc

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ platform \in {"linux", "darwin"}
  /\ displayLive \in BOOLEAN
  /\ installedVersion \in {"none", "old", "pinned"}
  /\ tccGranted \in BOOLEAN
  /\ runnerPhase \in {"idle", "installing", "failed"}
  /\ serverDbReason \in {"ready", "not-installed", "needs-permission", "installing", "install-failed"}
  /\ overwriteCount \in 0..2
  /\ pendingReconcile \in BOOLEAN

PinnedMacNeverOverwritten ==
  (platform = "darwin" /\ installedVersion = "pinned" /\ runnerPhase = "installing") => FALSE

ReconciledServerNeverStuckInstalling ==
  (~pendingReconcile /\ runnerPhase # "installing") => (serverDbReason # "installing")

ReadyImpliesPinnedBinaryAndPlatformPrereqs ==
  (LocalReason = "ready") =>
    /\ installedVersion # "none"
    /\ (platform = "darwin" => tccGranted)
    /\ (platform = "linux" => displayLive)
====
