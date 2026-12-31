-------------------- MODULE LocalDesktopHostLifecycle --------------------
EXTENDS Naturals
CONSTANT Mut
(* Mut selects "none" (fixed layout: new hosts run from a versioned runtime
   directory outside the app install dir) or negative controls:
   "spawnInsideAppDir" (launch the host inside <install>/local-host so app-dir
   swaps fail on Windows file locks while the host runs), "stopBusyHostOnUpgrade"
   (force-stop the host during AppUpgrade to unlock files, interrupting work),
   plus the pre-existing controls "reattachStale", "killOnParentExit",
   "ignoreRunnerInFlight", and "swapWhileBusy". *)
VARIABLES hostState, parentAlive, hostVersion, appVersion,
  srvInFlight, runInFlight, rtFile, pendingSwap,
  interrupted, staleAttached, busySwapped,
  hostInAppDir, swapFailed, reattachDropped
vars == <<hostState, parentAlive, hostVersion, appVersion,
  srvInFlight, runInFlight, rtFile, pendingSwap,
  interrupted, staleAttached, busySwapped,
  hostInAppDir, swapFailed, reattachDropped>>
Total == srvInFlight + runInFlight
TypeOK ==
  /\ hostState \in {"stopped", "running", "parent_exited_draining"}
  /\ parentAlive \in BOOLEAN /\ hostVersion \in {"v1", "v2"} /\ appVersion \in {"v1", "v2"}
  /\ srvInFlight \in 0..2 /\ runInFlight \in 0..2 /\ rtFile \in {"absent", "live", "stale"}
  /\ pendingSwap \in BOOLEAN /\ interrupted \in BOOLEAN /\ staleAttached \in BOOLEAN /\ busySwapped \in BOOLEAN
  /\ hostInAppDir \in BOOLEAN /\ swapFailed \in BOOLEAN /\ reattachDropped \in BOOLEAN
Init ==
  /\ hostState = "stopped" /\ parentAlive = FALSE /\ hostVersion = "v1" /\ appVersion = "v1"
  /\ srvInFlight = 0 /\ runInFlight = 0 /\ rtFile = "absent" /\ pendingSwap = FALSE
  /\ interrupted = FALSE /\ staleAttached = FALSE /\ busySwapped = FALSE
  /\ hostInAppDir = FALSE /\ swapFailed = FALSE /\ reattachDropped = FALSE
LaunchFresh ==
  /\ ~parentAlive /\ hostState = "stopped" /\ rtFile \in {"absent", "stale"}
  /\ IF Mut = "reattachStale" /\ rtFile = "stale"
     THEN /\ staleAttached' = TRUE /\ hostState' = "running" /\ parentAlive' = TRUE
          /\ pendingSwap' = FALSE /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, interrupted, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
     ELSE /\ hostState' = "running" /\ parentAlive' = TRUE /\ hostVersion' = appVersion
          /\ rtFile' = "live" /\ pendingSwap' = FALSE
          /\ hostInAppDir' = (Mut = "spawnInsideAppDir")
          /\ UNCHANGED <<appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped, swapFailed, reattachDropped>>
AppUpgrade ==
  /\ appVersion = "v1"
  /\ IF Mut = "stopBusyHostOnUpgrade" /\ hostState \in {"running", "parent_exited_draining"} /\ Total > 0
     THEN /\ hostState' = "stopped" /\ hostVersion' = "v2" /\ appVersion' = "v2"
          /\ rtFile' = "absent" /\ pendingSwap' = FALSE /\ srvInFlight' = 0 /\ runInFlight' = 0
          /\ interrupted' = TRUE /\ hostInAppDir' = FALSE
          /\ UNCHANGED <<parentAlive, staleAttached, busySwapped, swapFailed, reattachDropped>>
     ELSE IF hostState \in {"running", "parent_exited_draining"} /\ hostInAppDir
     THEN /\ swapFailed' = TRUE
          /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, srvInFlight, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, reattachDropped>>
     ELSE /\ appVersion' = "v2"
          /\ UNCHANGED <<hostState, parentAlive, hostVersion, srvInFlight, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
StartSrv ==
  /\ hostState = "running" /\ srvInFlight < 2 /\ srvInFlight' = srvInFlight + 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
EndSrv ==
  /\ hostState \in {"running", "parent_exited_draining"} /\ srvInFlight > 0 /\ srvInFlight' = srvInFlight - 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
StartRun ==
  /\ hostState = "running" /\ runInFlight < 2 /\ runInFlight' = runInFlight + 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, srvInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
EndRun ==
  /\ hostState \in {"running", "parent_exited_draining"} /\ runInFlight > 0 /\ runInFlight' = runInFlight - 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, srvInFlight, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
ParentExit ==
  /\ parentAlive /\ hostState = "running" /\ parentAlive' = FALSE
  /\ IF Mut = "killOnParentExit"
     THEN /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
          /\ interrupted' = (interrupted \/ Total > 0) /\ srvInFlight' = 0 /\ runInFlight' = 0
          /\ UNCHANGED <<hostVersion, appVersion, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
     ELSE IF Mut = "ignoreRunnerInFlight" /\ srvInFlight = 0
     THEN /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
          /\ interrupted' = (interrupted \/ runInFlight > 0) /\ srvInFlight' = 0 /\ runInFlight' = 0
          /\ UNCHANGED <<hostVersion, appVersion, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
     ELSE IF Total = 0
     THEN /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
          /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
     ELSE /\ hostState' = "parent_exited_draining"
          /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
DrainExit ==
  /\ hostState = "parent_exited_draining" /\ Total = 0
  /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
  /\ UNCHANGED <<parentAlive, hostVersion, appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
AppReattach ==
  /\ ~parentAlive /\ hostState = "parent_exited_draining" /\ rtFile = "live"
  /\ parentAlive' = TRUE /\ hostState' = "running"
  /\ IF hostVersion = appVersion
     THEN /\ pendingSwap' = FALSE /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
     ELSE IF Total = 0
     THEN /\ hostVersion' = appVersion /\ pendingSwap' = FALSE
          /\ UNCHANGED <<appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
     ELSE IF Mut = "swapWhileBusy"
     THEN /\ hostVersion' = appVersion /\ pendingSwap' = FALSE /\ busySwapped' = TRUE /\ interrupted' = TRUE
          /\ UNCHANGED <<appVersion, srvInFlight, runInFlight, rtFile, staleAttached, hostInAppDir, swapFailed, reattachDropped>>
     ELSE /\ pendingSwap' = TRUE
          /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
SwapOnIdle ==
  /\ hostState = "running" /\ pendingSwap /\ Total = 0
  /\ hostVersion' = appVersion /\ pendingSwap' = FALSE
  /\ UNCHANGED <<hostState, parentAlive, appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
HostCrash ==
  /\ hostState \in {"running", "parent_exited_draining"} /\ Total = 0
  /\ hostState' = "stopped" /\ parentAlive' = FALSE /\ rtFile' = "stale" /\ pendingSwap' = FALSE
  /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
ExplicitStop ==
  /\ hostState \in {"running", "parent_exited_draining"}
  /\ hostState' = "stopped" /\ parentAlive' = FALSE /\ rtFile' = "absent"
  /\ srvInFlight' = 0 /\ runInFlight' = 0 /\ pendingSwap' = FALSE
  /\ UNCHANGED <<hostVersion, appVersion, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed, reattachDropped>>
ReattachAfterDrain ==
  /\ ~parentAlive /\ hostState = "stopped" /\ rtFile = "absent"
  /\ IF Mut = "silentReattachDrop"
     THEN /\ reattachDropped' = TRUE
          /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, srvInFlight, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed>>
     ELSE /\ hostState' = "running" /\ parentAlive' = TRUE /\ hostVersion' = appVersion
          /\ rtFile' = "live" /\ pendingSwap' = FALSE /\ reattachDropped' = FALSE
          /\ UNCHANGED <<appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped, hostInAppDir, swapFailed>>
Next ==
  \/ LaunchFresh \/ AppUpgrade \/ StartSrv \/ EndSrv \/ StartRun \/ EndRun
  \/ ParentExit \/ DrainExit \/ AppReattach \/ ReattachAfterDrain \/ SwapOnIdle \/ HostCrash \/ ExplicitStop
Spec == Init /\ [][Next]_vars
NeverInterruptActiveWork == ~interrupted
NeverReattachStale == ~staleAttached
NeverSwapWhileBusy == ~busySwapped
DrainingImpliesParentDead == (hostState = "parent_exited_draining") => ~parentAlive
RunningImpliesLiveRuntime == (hostState \in {"running", "parent_exited_draining"}) => (rtFile = "live")
AppSwapNotBlockedByHost == ~swapFailed
NeverDropReattachSilently == ~reattachDropped
==========================================================================
