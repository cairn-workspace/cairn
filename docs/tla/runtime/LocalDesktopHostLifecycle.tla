-------------------- MODULE LocalDesktopHostLifecycle --------------------
EXTENDS Naturals
CONSTANT Mut
VARIABLES hostState, parentAlive, hostVersion, appVersion,
  srvInFlight, runInFlight, rtFile, pendingSwap,
  interrupted, staleAttached, busySwapped
vars == <<hostState, parentAlive, hostVersion, appVersion,
  srvInFlight, runInFlight, rtFile, pendingSwap,
  interrupted, staleAttached, busySwapped>>
Total == srvInFlight + runInFlight
TypeOK ==
  /\ hostState \in {"stopped", "running", "parent_exited_draining"}
  /\ parentAlive \in BOOLEAN /\ hostVersion \in {"v1", "v2"} /\ appVersion \in {"v1", "v2"}
  /\ srvInFlight \in 0..2 /\ runInFlight \in 0..2 /\ rtFile \in {"absent", "live", "stale"}
  /\ pendingSwap \in BOOLEAN /\ interrupted \in BOOLEAN /\ staleAttached \in BOOLEAN /\ busySwapped \in BOOLEAN
Init ==
  /\ hostState = "stopped" /\ parentAlive = FALSE /\ hostVersion = "v1" /\ appVersion = "v1"
  /\ srvInFlight = 0 /\ runInFlight = 0 /\ rtFile = "absent" /\ pendingSwap = FALSE
  /\ interrupted = FALSE /\ staleAttached = FALSE /\ busySwapped = FALSE
LaunchFresh ==
  /\ ~parentAlive /\ hostState = "stopped" /\ rtFile \in {"absent", "stale"}
  /\ IF Mut = "reattachStale" /\ rtFile = "stale"
     THEN /\ staleAttached' = TRUE /\ hostState' = "running" /\ parentAlive' = TRUE
          /\ pendingSwap' = FALSE /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, interrupted, busySwapped>>
     ELSE /\ hostState' = "running" /\ parentAlive' = TRUE /\ hostVersion' = appVersion
          /\ rtFile' = "live" /\ pendingSwap' = FALSE
          /\ UNCHANGED <<appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped>>
AppUpgrade ==
  /\ appVersion = "v1" /\ appVersion' = "v2"
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, srvInFlight, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped>>
StartSrv ==
  /\ hostState = "running" /\ srvInFlight < 2 /\ srvInFlight' = srvInFlight + 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped>>
EndSrv ==
  /\ hostState \in {"running", "parent_exited_draining"} /\ srvInFlight > 0 /\ srvInFlight' = srvInFlight - 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped>>
StartRun ==
  /\ hostState = "running" /\ runInFlight < 2 /\ runInFlight' = runInFlight + 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, srvInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped>>
EndRun ==
  /\ hostState \in {"running", "parent_exited_draining"} /\ runInFlight > 0 /\ runInFlight' = runInFlight - 1
  /\ UNCHANGED <<hostState, parentAlive, hostVersion, appVersion, srvInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped>>
ParentExit ==
  /\ parentAlive /\ hostState = "running" /\ parentAlive' = FALSE
  /\ IF Mut = "killOnParentExit"
     THEN /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
          /\ interrupted' = (interrupted \/ Total > 0) /\ srvInFlight' = 0 /\ runInFlight' = 0
          /\ UNCHANGED <<hostVersion, appVersion, staleAttached, busySwapped>>
     ELSE IF Mut = "ignoreRunnerInFlight" /\ srvInFlight = 0
     THEN /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
          /\ interrupted' = (interrupted \/ runInFlight > 0) /\ srvInFlight' = 0 /\ runInFlight' = 0
          /\ UNCHANGED <<hostVersion, appVersion, staleAttached, busySwapped>>
     ELSE IF Total = 0
     THEN /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
          /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped>>
     ELSE /\ hostState' = "parent_exited_draining"
          /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, pendingSwap, interrupted, staleAttached, busySwapped>>
DrainExit ==
  /\ hostState = "parent_exited_draining" /\ Total = 0
  /\ hostState' = "stopped" /\ rtFile' = "absent" /\ pendingSwap' = FALSE
  /\ UNCHANGED <<parentAlive, hostVersion, appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped>>
AppReattach ==
  /\ ~parentAlive /\ hostState = "parent_exited_draining" /\ rtFile = "live"
  /\ parentAlive' = TRUE /\ hostState' = "running"
  /\ IF hostVersion = appVersion
     THEN /\ pendingSwap' = FALSE /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped>>
     ELSE IF Total = 0
     THEN /\ hostVersion' = appVersion /\ pendingSwap' = FALSE
          /\ UNCHANGED <<appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped>>
     ELSE IF Mut = "swapWhileBusy"
     THEN /\ hostVersion' = appVersion /\ pendingSwap' = FALSE /\ busySwapped' = TRUE /\ interrupted' = TRUE
          /\ UNCHANGED <<appVersion, srvInFlight, runInFlight, rtFile, staleAttached>>
     ELSE /\ pendingSwap' = TRUE
          /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped>>
SwapOnIdle ==
  /\ hostState = "running" /\ pendingSwap /\ Total = 0
  /\ hostVersion' = appVersion /\ pendingSwap' = FALSE
  /\ UNCHANGED <<hostState, parentAlive, appVersion, srvInFlight, runInFlight, rtFile, interrupted, staleAttached, busySwapped>>
HostCrash ==
  /\ hostState \in {"running", "parent_exited_draining"} /\ Total = 0
  /\ hostState' = "stopped" /\ parentAlive' = FALSE /\ rtFile' = "stale" /\ pendingSwap' = FALSE
  /\ UNCHANGED <<hostVersion, appVersion, srvInFlight, runInFlight, interrupted, staleAttached, busySwapped>>
ExplicitStop ==
  /\ hostState \in {"running", "parent_exited_draining"}
  /\ hostState' = "stopped" /\ parentAlive' = FALSE /\ rtFile' = "absent"
  /\ srvInFlight' = 0 /\ runInFlight' = 0 /\ pendingSwap' = FALSE
  /\ UNCHANGED <<hostVersion, appVersion, interrupted, staleAttached, busySwapped>>
Next ==
  \/ LaunchFresh \/ AppUpgrade \/ StartSrv \/ EndSrv \/ StartRun \/ EndRun
  \/ ParentExit \/ DrainExit \/ AppReattach \/ SwapOnIdle \/ HostCrash \/ ExplicitStop
Spec == Init /\ [][Next]_vars
NeverInterruptActiveWork == ~interrupted
NeverReattachStale == ~staleAttached
NeverSwapWhileBusy == ~busySwapped
DrainingImpliesParentDead == (hostState = "parent_exited_draining") => ~parentAlive
RunningImpliesLiveRuntime == (hostState \in {"running", "parent_exited_draining"}) => (rtFile = "live")
==========================================================================
