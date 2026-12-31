---- MODULE AppUpdateRelaunchFreshness ----
\* Formal concurrency and freshness model for single-click app updates:
\*   apps/nsh/src/lib/app-update.ts
\*   apps/nsh/src/lib/onboarding-update-policy.ts
\*   apps/nsh/src/store/app-store/ui-state.ts
\*   apps/nsh/native/src/version_updater.rs (macOS & Windows quit-to-install handoff)
\*
\* Models the interaction between background update checks, stale mirrors,
\* abortable JS latest.json peeks during relaunch, nsh-core's process-wide
\* operation mutex, and voluntary quit-to-install handoff vs explicit relaunch.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "relaunchSkipsRecheck"            relaunch installs stale ready archive even when online with newer remote
\*   "relaunchTimeoutAcquiresRustLock" timed-out relaunch check collides with an in-flight nsh-core lock
\*   "staleMirrorDowngrades"           check while ready accepts an older version from a stale mirror
\*   "installWithoutArchive"           relaunch calls installAndRestart when no verified archive exists
\*   "quitOverridesRelaunch"           late quit handoff overwrites a claimed relaunch and double-installs
\*   "quitHandoffStaleVersion"         background upgrade to v2 leaves quit handoff pinned to stale v1
\*   "macosDropsBackupBeforeCommit"    macOS deletes N-1 backup before boot-health commit (#8940)

EXTENDS Naturals

CONSTANTS Mut

VARIABLES
  phase,
  readyVersion,
  remoteVersion,
  nshArchiveVersion,
  nshLockHeld,
  recheckOnline,
  installedVersion,
  rollbackBackupVersion,
  bootHealthPending,
  rollbackBroken,
  relaunchInstalledStale,
  concurrentRustOp,
  downgradedReady,
  installedWithoutArchive,
  quitHandoffScheduled,
  quitHandoffVersion,
  relaunchClaimed,
  doubleInstallConflict,
  quitInstalledStale

vars == <<phase, readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
          recheckOnline, installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale,
          concurrentRustOp, downgradedReady, installedWithoutArchive,
          quitHandoffScheduled, quitHandoffVersion, relaunchClaimed,
          doubleInstallConflict, quitInstalledStale>>

MaxVer == 2

Init ==
  /\ phase = "idle"
  /\ readyVersion = 0
  /\ remoteVersion = 1
  /\ nshArchiveVersion = 0
  /\ nshLockHeld = FALSE
  /\ recheckOnline = TRUE
  /\ installedVersion = 0
  /\ rollbackBackupVersion = 0
  /\ bootHealthPending = FALSE
  /\ rollbackBroken = FALSE
  /\ relaunchInstalledStale = FALSE
  /\ concurrentRustOp = FALSE
  /\ downgradedReady = FALSE
  /\ installedWithoutArchive = FALSE
  /\ quitHandoffScheduled = FALSE
  /\ quitHandoffVersion = 0
  /\ relaunchClaimed = FALSE
  /\ doubleInstallConflict = FALSE
  /\ quitInstalledStale = FALSE

\* Remote publishes a newer version on the release channel.
PublishNewer ==
  /\ remoteVersion < MaxVer
  /\ remoteVersion' = remoteVersion + 1
  /\ UNCHANGED <<phase, readyVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive,
                 quitHandoffScheduled, quitHandoffVersion, relaunchClaimed,
                 doubleInstallConflict, quitInstalledStale>>

\* Network flips between reachable and offline/timeout.
ToggleOnline ==
  /\ recheckOnline' = ~recheckOnline
  /\ UNCHANGED <<phase, readyVersion, remoteVersion, nshArchiveVersion,
                 nshLockHeld, installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive,
                 quitHandoffScheduled, quitHandoffVersion, relaunchClaimed,
                 doubleInstallConflict, quitInstalledStale>>

\* Background check downloads and stages the latest version when idle or newer than ready.
\* If a quit handoff watcher is already scheduled, refresh its target intent atomically.
BgCheckFresh ==
  /\ phase \in {"idle", "ready"}
  /\ ~nshLockHeld
  /\ recheckOnline
  /\ remoteVersion > readyVersion
  /\ phase' = "ready"
  /\ readyVersion' = remoteVersion
  /\ nshArchiveVersion' = remoteVersion
  /\ IF quitHandoffScheduled /\ Mut # "quitHandoffStaleVersion"
       THEN quitHandoffVersion' = remoteVersion
       ELSE UNCHANGED quitHandoffVersion
  /\ UNCHANGED <<remoteVersion, nshLockHeld, recheckOnline, installedVersion,
                 rollbackBackupVersion, bootHealthPending, rollbackBroken,
                 relaunchInstalledStale, concurrentRustOp, downgradedReady,
                 installedWithoutArchive, quitHandoffScheduled, relaunchClaimed,
                 doubleInstallConflict, quitInstalledStale>>

\* Background check hits a stale mirror returning an older version (1 < readyVersion).
BgCheckStaleMirror ==
  /\ phase = "ready"
  /\ readyVersion > 1
  /\ ~nshLockHeld
  /\ IF Mut = "staleMirrorDowngrades"
       THEN /\ readyVersion' = 1
            /\ nshArchiveVersion' = 1
            /\ downgradedReady' = TRUE
       ELSE /\ UNCHANGED <<readyVersion, nshArchiveVersion, downgradedReady>>
  /\ UNCHANGED <<phase, remoteVersion, nshLockHeld, recheckOnline,
                 installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale, concurrentRustOp,
                 installedWithoutArchive, quitHandoffScheduled, quitHandoffVersion,
                 relaunchClaimed, doubleInstallConflict, quitInstalledStale>>

\* Async quit-to-install handoff registration after staging completes.
\* Monotonic rule: once explicit relaunch is claimed, late quit handoff must be ignored.
ScheduleQuitHandoff ==
  /\ phase \in {"ready", "peeking", "upgrading", "installing"}
  /\ readyVersion > 0
  /\ IF relaunchClaimed
       THEN IF Mut = "quitOverridesRelaunch"
              THEN /\ quitHandoffScheduled' = TRUE
                   /\ quitHandoffVersion' = readyVersion
                   /\ doubleInstallConflict' = TRUE
              ELSE UNCHANGED <<quitHandoffScheduled, quitHandoffVersion, doubleInstallConflict>>
       ELSE /\ quitHandoffScheduled' = TRUE
            /\ quitHandoffVersion' = readyVersion
            /\ UNCHANGED doubleInstallConflict
  /\ UNCHANGED <<phase, readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive,
                 relaunchClaimed, quitInstalledStale>>

\* User voluntarily quits (Cmd+Q / window close) while app is running.
\* Watcher runs only after PID exit and swaps the latest recorded ready archive without relaunching.
VoluntaryQuit ==
  /\ phase = "ready"
  /\ quitHandoffScheduled
  /\ ~relaunchClaimed
  /\ phase' = "installing"
  /\ installedVersion' = quitHandoffVersion
  /\ rollbackBackupVersion' = IF Mut = "macosDropsBackupBeforeCommit" THEN 0 ELSE installedVersion
  /\ bootHealthPending' = TRUE
  /\ rollbackBroken' = (rollbackBroken \/ (Mut = "macosDropsBackupBeforeCommit"))
  /\ quitInstalledStale' = (quitInstalledStale \/ (quitHandoffVersion < readyVersion))
  /\ quitHandoffScheduled' = FALSE
  /\ UNCHANGED <<readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, relaunchInstalledStale, concurrentRustOp,
                 downgradedReady, installedWithoutArchive, quitHandoffVersion,
                 relaunchClaimed, doubleInstallConflict>>

\* User presses Restart & update.
\* Claims relaunch monotonically (canceling any pending quit handoff).
\* Peeking uses abortable JS fetch so it never holds nshLockHeld.
RelaunchClick ==
  /\ phase = "ready"
  /\ readyVersion > 0
  /\ relaunchClaimed' = TRUE
  /\ quitHandoffScheduled' = FALSE
  /\ IF Mut = "relaunchSkipsRecheck"
       THEN /\ phase' = "installing"
            /\ installedVersion' = readyVersion
            /\ rollbackBackupVersion' = installedVersion
            /\ bootHealthPending' = TRUE
            /\ relaunchInstalledStale' =
                 (relaunchInstalledStale \/ (recheckOnline /\ remoteVersion > readyVersion))
            /\ UNCHANGED <<nshLockHeld, concurrentRustOp, installedWithoutArchive, rollbackBroken>>
       ELSE IF Mut = "relaunchTimeoutAcquiresRustLock"
              THEN /\ nshLockHeld' = TRUE
                   /\ concurrentRustOp' = TRUE
                   /\ phase' = "peeking"
                   /\ UNCHANGED <<installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale, installedWithoutArchive>>
              ELSE IF Mut = "installWithoutArchive"
                     THEN /\ phase' = "installing"
                          /\ nshArchiveVersion' = 0
                          /\ installedWithoutArchive' = TRUE
                          /\ installedVersion' = readyVersion
                          /\ rollbackBackupVersion' = installedVersion
                          /\ bootHealthPending' = TRUE
                          /\ UNCHANGED <<nshLockHeld, relaunchInstalledStale, concurrentRustOp, rollbackBroken>>
                     ELSE /\ phase' = "peeking"
                          /\ UNCHANGED <<nshLockHeld, installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale,
                                         concurrentRustOp, installedWithoutArchive>>
  /\ UNCHANGED <<readyVersion, remoteVersion, recheckOnline, downgradedReady,
                 quitHandoffVersion, doubleInstallConflict, quitInstalledStale>>
  /\ IF Mut = "installWithoutArchive" THEN TRUE ELSE UNCHANGED nshArchiveVersion

\* Peek completed: if online with a newer remote, acquire nsh lock to download & stage it.
PeekFindsNewer ==
  /\ phase = "peeking"
  /\ recheckOnline
  /\ remoteVersion > readyVersion
  /\ ~nshLockHeld
  /\ phase' = "upgrading"
  /\ nshLockHeld' = TRUE
  /\ UNCHANGED <<readyVersion, remoteVersion, nshArchiveVersion, recheckOnline,
                 installedVersion, rollbackBackupVersion, bootHealthPending, rollbackBroken, relaunchInstalledStale, concurrentRustOp,
                 downgradedReady, installedWithoutArchive, quitHandoffScheduled,
                 quitHandoffVersion, relaunchClaimed, doubleInstallConflict,
                 quitInstalledStale>>

\* Signed download+stage finishes and hands off directly to installAndRestart.
UpgradeAndInstall ==
  /\ phase = "upgrading"
  /\ nshLockHeld
  /\ phase' = "installing"
  /\ readyVersion' = remoteVersion
  /\ nshArchiveVersion' = remoteVersion
  /\ nshLockHeld' = FALSE
  /\ installedVersion' = remoteVersion
  /\ rollbackBackupVersion' = IF Mut = "macosDropsBackupBeforeCommit" THEN 0 ELSE installedVersion
  /\ bootHealthPending' = TRUE
  /\ rollbackBroken' = (rollbackBroken \/ (Mut = "macosDropsBackupBeforeCommit"))
  /\ UNCHANGED <<remoteVersion, recheckOnline, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive,
                 quitHandoffScheduled, quitHandoffVersion, relaunchClaimed,
                 doubleInstallConflict, quitInstalledStale>>

\* Peek timed out, failed, or matched/lagged readyVersion: install the verified local archive.
PeekFallsBackToReady ==
  /\ phase = "peeking"
  /\ (~recheckOnline \/ remoteVersion <= readyVersion)
  /\ ~nshLockHeld
  /\ nshArchiveVersion = readyVersion
  /\ phase' = "installing"
  /\ installedVersion' = nshArchiveVersion
  /\ rollbackBackupVersion' = IF Mut = "macosDropsBackupBeforeCommit" THEN 0 ELSE installedVersion
  /\ bootHealthPending' = TRUE
  /\ rollbackBroken' = (rollbackBroken \/ (Mut = "macosDropsBackupBeforeCommit"))
  /\ UNCHANGED <<readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, relaunchInstalledStale, concurrentRustOp,
                 downgradedReady, installedWithoutArchive, quitHandoffScheduled,
                 quitHandoffVersion, relaunchClaimed, doubleInstallConflict,
                 quitInstalledStale>>

BootCommitHealthy ==
  /\ phase = "installing"
  /\ bootHealthPending
  /\ bootHealthPending' = FALSE
  /\ rollbackBackupVersion' = 0
  /\ UNCHANGED <<phase, readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, installedVersion, rollbackBroken, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive,
                 quitHandoffScheduled, quitHandoffVersion, relaunchClaimed,
                 doubleInstallConflict, quitInstalledStale>>

BootRollbackToPrev ==
  /\ phase = "installing"
  /\ bootHealthPending
  /\ installedVersion' = rollbackBackupVersion
  /\ bootHealthPending' = FALSE
  /\ UNCHANGED <<phase, readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, rollbackBackupVersion, rollbackBroken, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive,
                 quitHandoffScheduled, quitHandoffVersion, relaunchClaimed,
                 doubleInstallConflict, quitInstalledStale>>

Next ==
  \/ PublishNewer
  \/ ToggleOnline
  \/ BgCheckFresh
  \/ BgCheckStaleMirror
  \/ ScheduleQuitHandoff
  \/ VoluntaryQuit
  \/ RelaunchClick
  \/ PeekFindsNewer
  \/ UpgradeAndInstall
  \/ PeekFallsBackToReady
  \/ BootCommitHealthy
  \/ BootRollbackToPrev

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"idle", "ready", "peeking", "upgrading", "installing"}
  /\ readyVersion \in 0..MaxVer
  /\ remoteVersion \in 1..MaxVer
  /\ nshArchiveVersion \in 0..MaxVer
  /\ nshLockHeld \in BOOLEAN
  /\ recheckOnline \in BOOLEAN
  /\ installedVersion \in 0..MaxVer
  /\ rollbackBackupVersion \in 0..MaxVer
  /\ bootHealthPending \in BOOLEAN
  /\ rollbackBroken \in BOOLEAN
  /\ relaunchInstalledStale \in BOOLEAN
  /\ concurrentRustOp \in BOOLEAN
  /\ downgradedReady \in BOOLEAN
  /\ installedWithoutArchive \in BOOLEAN
  /\ quitHandoffScheduled \in BOOLEAN
  /\ quitHandoffVersion \in 0..MaxVer
  /\ relaunchClaimed \in BOOLEAN
  /\ doubleInstallConflict \in BOOLEAN
  /\ quitInstalledStale \in BOOLEAN

InvRelaunchUpgradesToLatest == ~relaunchInstalledStale
InvNoConcurrentRustOp == ~concurrentRustOp
InvNeverDowngradesReady == ~downgradedReady
InvNoInstallWithoutArchive == ~installedWithoutArchive
InvNoDoubleInstallConflict == ~doubleInstallConflict
InvQuitHandoffInstallsLatestReady == ~quitInstalledStale
InvRollbackBackupPreservedUntilCommit == ~rollbackBroken
====
