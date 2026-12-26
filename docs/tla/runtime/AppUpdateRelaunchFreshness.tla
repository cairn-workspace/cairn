---- MODULE AppUpdateRelaunchFreshness ----
\* Formal concurrency and freshness model for single-click app updates:
\*   apps/nsh/src/lib/app-update.ts
\*   apps/nsh/src/lib/onboarding-update-policy.ts
\*   apps/nsh/src/store/app-store/ui-state.ts
\*
\* Models the interaction between background update checks, stale mirrors,
\* abortable JS latest.json peeks during relaunch, and nsh-core's process-wide
\* Found operation mutex (which cannot be aborted once checkForUpdate starts).
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "relaunchSkipsRecheck"          relaunch installs stale ready archive even when online with newer remote
\*   "relaunchTimeoutAcquiresRustLock" timed-out relaunch check collides with an in-flight nsh-core lock
\*   "staleMirrorDowngrades"         check while ready accepts an older version from a stale mirror
\*   "installWithoutArchive"         relaunch calls installAndRestart when no verified archive exists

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
  relaunchInstalledStale,
  concurrentRustOp,
  downgradedReady,
  installedWithoutArchive

vars == <<phase, readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
          recheckOnline, installedVersion, relaunchInstalledStale,
          concurrentRustOp, downgradedReady, installedWithoutArchive>>

MaxVer == 2

Init ==
  /\ phase = "idle"
  /\ readyVersion = 0
  /\ remoteVersion = 1
  /\ nshArchiveVersion = 0
  /\ nshLockHeld = FALSE
  /\ recheckOnline = TRUE
  /\ installedVersion = 0
  /\ relaunchInstalledStale = FALSE
  /\ concurrentRustOp = FALSE
  /\ downgradedReady = FALSE
  /\ installedWithoutArchive = FALSE

\* Remote publishes a newer version on the release channel.
PublishNewer ==
  /\ remoteVersion < MaxVer
  /\ remoteVersion' = remoteVersion + 1
  /\ UNCHANGED <<phase, readyVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, installedVersion, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive>>

\* Network flips between reachable and offline/timeout.
ToggleOnline ==
  /\ recheckOnline' = ~recheckOnline
  /\ UNCHANGED <<phase, readyVersion, remoteVersion, nshArchiveVersion,
                 nshLockHeld, installedVersion, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive>>

\* Background check downloads and stages the latest version when idle or newer than ready.
BgCheckFresh ==
  /\ phase \in {"idle", "ready"}
  /\ ~nshLockHeld
  /\ recheckOnline
  /\ remoteVersion > readyVersion
  /\ phase' = "ready"
  /\ readyVersion' = remoteVersion
  /\ nshArchiveVersion' = remoteVersion
  /\ UNCHANGED <<remoteVersion, nshLockHeld, recheckOnline, installedVersion,
                 relaunchInstalledStale, concurrentRustOp, downgradedReady,
                 installedWithoutArchive>>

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
                 installedVersion, relaunchInstalledStale, concurrentRustOp,
                 installedWithoutArchive>>

\* User presses Restart & update.
\* Peeking uses abortable JS fetch so it never holds nshLockHeld.
RelaunchClick ==
  /\ phase = "ready"
  /\ readyVersion > 0
  /\ IF Mut = "relaunchSkipsRecheck"
       THEN /\ phase' = "installing"
            /\ installedVersion' = readyVersion
            /\ relaunchInstalledStale' =
                 (relaunchInstalledStale \/ (recheckOnline /\ remoteVersion > readyVersion))
            /\ UNCHANGED <<nshLockHeld, concurrentRustOp, installedWithoutArchive>>
       ELSE IF Mut = "relaunchTimeoutAcquiresRustLock"
              THEN /\ nshLockHeld' = TRUE
                   /\ concurrentRustOp' = TRUE
                   /\ phase' = "peeking"
                   /\ UNCHANGED <<installedVersion, relaunchInstalledStale, installedWithoutArchive>>
              ELSE IF Mut = "installWithoutArchive"
                     THEN /\ phase' = "installing"
                          /\ nshArchiveVersion' = 0
                          /\ installedWithoutArchive' = TRUE
                          /\ installedVersion' = readyVersion
                          /\ UNCHANGED <<nshLockHeld, relaunchInstalledStale, concurrentRustOp>>
                     ELSE /\ phase' = "peeking"
                          /\ UNCHANGED <<nshLockHeld, installedVersion, relaunchInstalledStale,
                                         concurrentRustOp, installedWithoutArchive>>
  /\ UNCHANGED <<readyVersion, remoteVersion, recheckOnline, downgradedReady>>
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
                 installedVersion, relaunchInstalledStale, concurrentRustOp,
                 downgradedReady, installedWithoutArchive>>

\* Signed download+stage finishes and hands off directly to installAndRestart.
UpgradeAndInstall ==
  /\ phase = "upgrading"
  /\ nshLockHeld
  /\ phase' = "installing"
  /\ readyVersion' = remoteVersion
  /\ nshArchiveVersion' = remoteVersion
  /\ nshLockHeld' = FALSE
  /\ installedVersion' = remoteVersion
  /\ UNCHANGED <<remoteVersion, recheckOnline, relaunchInstalledStale,
                 concurrentRustOp, downgradedReady, installedWithoutArchive>>

\* Peek timed out, failed, or matched/lagged readyVersion: install the verified local archive.
PeekFallsBackToReady ==
  /\ phase = "peeking"
  /\ (~recheckOnline \/ remoteVersion <= readyVersion)
  /\ ~nshLockHeld
  /\ nshArchiveVersion = readyVersion
  /\ phase' = "installing"
  /\ installedVersion' = nshArchiveVersion
  /\ UNCHANGED <<readyVersion, remoteVersion, nshArchiveVersion, nshLockHeld,
                 recheckOnline, relaunchInstalledStale, concurrentRustOp,
                 downgradedReady, installedWithoutArchive>>

Next ==
  \/ PublishNewer
  \/ ToggleOnline
  \/ BgCheckFresh
  \/ BgCheckStaleMirror
  \/ RelaunchClick
  \/ PeekFindsNewer
  \/ UpgradeAndInstall
  \/ PeekFallsBackToReady

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"idle", "ready", "peeking", "upgrading", "installing"}
  /\ readyVersion \in 0..MaxVer
  /\ remoteVersion \in 1..MaxVer
  /\ nshArchiveVersion \in 0..MaxVer
  /\ nshLockHeld \in BOOLEAN
  /\ recheckOnline \in BOOLEAN
  /\ installedVersion \in 0..MaxVer
  /\ relaunchInstalledStale \in BOOLEAN
  /\ concurrentRustOp \in BOOLEAN
  /\ downgradedReady \in BOOLEAN
  /\ installedWithoutArchive \in BOOLEAN

InvRelaunchUpgradesToLatest == ~relaunchInstalledStale
InvNoConcurrentRustOp == ~concurrentRustOp
InvNeverDowngradesReady == ~downgradedReady
InvNoInstallWithoutArchive == ~installedWithoutArchive
====
