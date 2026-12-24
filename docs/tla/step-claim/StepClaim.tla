----------------------------- MODULE StepClaim -----------------------------
\* Action-to-code map, bounds and assumptions: ../SKILL.md
EXTENDS Naturals, FiniteSets

CONSTANTS Machines, NoMachine, ExecIds, InitialHome,
          MaxClaims, MaxPartitions, MaxCrashes, MaxRebinds,
          MaxLateEnqueues, ClaimChecksArchive, ApplyChecksArchive

VARIABLES
  st, sm, fresh, progressed, probeDue,
  phase, stopPending, archived, archiveStop,
  online, presenceFresh, home,
  connected, dm, stopEvt, stopInHand, journal, jout, jstop,
  ex,
  holder, staleApply, stopDelivered,
  claims, partitions, crashes, rebinds, enqueues

server  == <<st, sm, fresh, progressed, probeDue, phase, stopPending, archived, archiveStop,
             online, presenceFresh, home>>
arch    == <<archived, archiveStop>>
daemon  == <<connected, dm, stopEvt, stopInHand, journal, jout, jstop>>
ghosts  == <<holder, staleApply, stopDelivered>>
budgets == <<claims, partitions, crashes, rebinds, enqueues>>
vars    == <<server, daemon, ex, ghosts, budgets>>

None     == 0
Statuses == {"pending", "claimed", "done", "failed", "stopped", "waiting_quota"}
Stages   == {"idle", "preparing", "running", "reporting", "applying", "orphan", "gone"}
Working  == {"preparing", "running"}
Live     == {"preparing", "running", "reporting", "applying"}
Outcomes == {"success", "failed", "stopped", "quota"}
Terminal == {"done", "failed", "stopped"}

Idle == [mach |-> InitialHome, stage |-> "idle", beat |-> FALSE,
         halt |-> FALSE, out |-> "none", seen |-> 0]

TypeOK ==
  /\ st \in Statuses
  /\ sm \in Machines \cup {NoMachine}
  /\ fresh \in BOOLEAN /\ progressed \in BOOLEAN /\ probeDue \in BOOLEAN
  /\ phase \in {"open", "closed"}
  /\ stopPending \in BOOLEAN
  /\ archived \in BOOLEAN /\ archiveStop \in {"none", "requested", "acknowledged"}
  /\ enqueues \in 0..MaxLateEnqueues
  /\ online \in [Machines -> BOOLEAN] /\ presenceFresh \in [Machines -> BOOLEAN]
  /\ home \in Machines
  /\ connected \in [Machines -> BOOLEAN]
  /\ dm \in [Machines -> {"down", "recovering", "up"}]
  /\ stopEvt \in [Machines -> BOOLEAN] /\ stopInHand \in [Machines -> BOOLEAN]
  /\ journal \in [Machines -> {"none", "active", "awaiting"}]
  /\ jout \in [Machines -> Outcomes \cup {"none"}]
  /\ jstop \in [Machines -> BOOLEAN]
  /\ ex \in [ExecIds -> [mach : Machines, stage : Stages, beat : BOOLEAN,
                         halt : BOOLEAN, out : Outcomes \cup {"none"},
                         seen : 0..MaxClaims]]
  /\ holder \in ExecIds \cup {None}
  /\ staleApply \in BOOLEAN
  /\ stopDelivered \in [Machines -> BOOLEAN]

Init ==
  /\ st = "pending" /\ sm = NoMachine /\ fresh = TRUE /\ progressed = FALSE
  /\ probeDue = FALSE
  /\ phase = "open" /\ stopPending = FALSE
  /\ archived = FALSE /\ archiveStop = "none"
  /\ online = [m \in Machines |-> TRUE] /\ presenceFresh = [m \in Machines |-> TRUE]
  /\ home = InitialHome
  /\ connected = [m \in Machines |-> TRUE]
  /\ dm = [m \in Machines |-> "up"]
  /\ stopEvt = [m \in Machines |-> FALSE] /\ stopInHand = [m \in Machines |-> FALSE]
  /\ journal = [m \in Machines |-> "none"] /\ jout = [m \in Machines |-> "none"]
  /\ jstop = [m \in Machines |-> FALSE]
  /\ ex = [e \in ExecIds |-> Idle]
  /\ holder = None /\ staleApply = FALSE
  /\ stopDelivered = [m \in Machines |-> FALSE]
  /\ claims = 0 /\ partitions = 0 /\ crashes = 0 /\ rebinds = 0 /\ enqueues = 0

FreeIds == {e \in ExecIds : ex[e].stage = "idle"}
NextId  == CHOOSE e \in FreeIds : \A f \in FreeIds : e <= f
NewExec(m, stage, out) ==
  [mach |-> m, stage |-> stage, beat |-> FALSE, halt |-> FALSE, out |-> out, seen |-> 0]
Gone == [Idle EXCEPT !.stage = "gone"]

Involved(m) ==
  \/ home = m \/ sm = m \/ journal[m] /= "none"
  \/ \E e \in ExecIds : ex[e].mach = m /\ ex[e].stage \in Live \cup {"orphan"}

KeepsFresh ==
  /\ sm /= NoMachine
  /\ connected[sm]
  /\ \E e \in ExecIds : ex[e].mach = sm /\ ex[e].stage \in Working /\ ex[e].beat

InFlight(m) == {e \in ExecIds : ex[e].mach = m /\ ex[e].stage \in Live}
Carrier(m)  == IF InFlight(m) = {} THEN None ELSE CHOOSE e \in InFlight(m) : TRUE

ClaimAllowed == ~(ClaimChecksArchive /\ archived)

SettledAs(o) == IF ApplyChecksArchive /\ archiveStop /= "none" THEN "stopped" ELSE o

----------------------------------------------------------------------------

TryClaim(m) ==
  /\ dm[m] = "up" /\ connected[m]
  /\ st = "pending" /\ m \in Machines
  /\ ClaimAllowed
  /\ claims < MaxClaims
  /\ IF Carrier(m) /= None
       THEN /\ holder' = Carrier(m)
            /\ UNCHANGED <<ex, journal, jout, jstop>>
       ELSE /\ FreeIds /= {}
            /\ LET e == NextId IN
                 /\ ex' = [ex EXCEPT ![e] = NewExec(m, "preparing", "none")]
                 /\ holder' = e
            /\ journal' = [journal EXCEPT ![m] = "active"]
            /\ jout' = [jout EXCEPT ![m] = "none"]
            /\ jstop' = [jstop EXCEPT ![m] = FALSE]
  /\ st' = "claimed" /\ sm' = m /\ fresh' = TRUE /\ progressed' = FALSE
  /\ claims' = claims + 1
  /\ UNCHANGED <<probeDue, phase, stopPending, arch, online, presenceFresh, home,
                 connected, dm, stopEvt, stopInHand,
                 staleApply, stopDelivered, partitions, crashes, rebinds, enqueues>>

TryClaimResponseLost(m) ==
  /\ dm[m] = "up" /\ connected[m]
  /\ st = "pending" /\ m \in Machines
  /\ ClaimAllowed
  /\ claims < MaxClaims
  /\ st' = "claimed" /\ sm' = m /\ fresh' = TRUE /\ progressed' = FALSE
  /\ holder' = Carrier(m)
  /\ claims' = claims + 1
  /\ UNCHANGED <<probeDue, phase, stopPending, arch, online, presenceFresh, home,
                 daemon, ex, staleApply, stopDelivered, partitions, crashes, rebinds, enqueues>>

StartSession(e) ==
  /\ ex[e].stage = "preparing" /\ ~ex[e].halt
  /\ ex' = [ex EXCEPT ![e].stage = "running"]
  /\ UNCHANGED <<server, daemon, ghosts, budgets>>

HeartbeatStep(e) ==
  LET m == ex[e].mach IN
  /\ ex[e].stage \in Working /\ connected[m]
  /\ sm = m
  /\ st = "claimed"
  /\ ~(fresh /\ progressed /\ ex[e].beat)
  /\ fresh' = TRUE /\ progressed' = TRUE
  /\ ex' = [ex EXCEPT ![e].beat = TRUE]
  /\ UNCHANGED <<st, sm, probeDue, phase, stopPending, arch, online, presenceFresh, home,
                 daemon, ghosts, budgets>>

HeartbeatRefused(e) ==
  LET m == ex[e].mach IN
  /\ ex[e].stage \in Working /\ connected[m]
  /\ (sm /= m \/ st /= "claimed")
  /\ ~ex[e].halt
  /\ ex' = [ex EXCEPT ![e].halt = TRUE]
  /\ UNCHANGED <<server, daemon, ghosts, budgets>>

FinishOutcomes(e) ==
  IF ex[e].stage = "preparing"
    THEN IF ex[e].halt THEN {"failed", "stopped"} ELSE {"failed"}
  ELSE IF ex[e].halt THEN {"stopped", "success"}
  ELSE {"success", "failed", "quota"}

FinishSession(e) ==
  LET m == ex[e].mach IN
  /\ ex[e].stage \in Working
  /\ \E o \in FinishOutcomes(e) :
       /\ ex' = [ex EXCEPT ![e].stage = "reporting", ![e].out = o,
                                 ![e].beat = FALSE, ![e].halt = FALSE]
       /\ jout' = [jout EXCEPT ![m] = o]
  /\ journal' = [journal EXCEPT ![m] = "awaiting"]
  /\ UNCHANGED <<server, connected, dm, stopEvt, stopInHand, jstop, ghosts, budgets>>

ApplyOutcome(e) ==
  LET m       == ex[e].mach
      o       == ex[e].out
      orphan  == ex[e].stage = "orphan" IN
  /\ st' = SettledAs(CASE o = "quota"   -> "waiting_quota"
                        [] o = "success" -> "done"
                        [] o = "failed"  -> "failed"
                        [] o = "stopped" -> "stopped")
  /\ archiveStop' = "none"
  /\ probeDue' = FALSE
  /\ stopPending' = FALSE
  /\ staleApply' = (staleApply \/ (holder /= e /\ ~(orphan /\ ex[e].seen = claims)))
  /\ holder' = None
  /\ ex' = [ex EXCEPT ![e] = Gone]
  /\ journal' = IF orphan THEN journal ELSE [journal EXCEPT ![m] = "none"]
  /\ jout' = IF orphan THEN jout ELSE [jout EXCEPT ![m] = "none"]
  /\ jstop' = IF orphan THEN jstop ELSE [jstop EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<sm, fresh, progressed, phase, archived, online, presenceFresh, home,
                 connected, dm, stopEvt, stopInHand, stopDelivered, budgets>>

FinishStepOwnedCheck(e) ==
  LET m == ex[e].mach IN
  /\ ex[e].stage = "reporting"
  /\ IF connected[m] /\ (sm = m \/ (sm = NoMachine /\ st /= "claimed"))
       THEN IF st /= "claimed"
              THEN /\ ex' = [ex EXCEPT ![e] = Gone]
                   /\ journal' = [journal EXCEPT ![m] = "none"]
                   /\ jout' = [jout EXCEPT ![m] = "none"]
                   /\ jstop' = [jstop EXCEPT ![m] = FALSE]
                   /\ UNCHANGED <<server, ghosts>>
              ELSE IF ex[e].out = "success"
              THEN /\ ex' = [ex EXCEPT ![e].stage = "applying", ![e].seen = claims]
                   /\ UNCHANGED <<server, journal, jout, jstop, ghosts>>
              ELSE ApplyOutcome(e)
       ELSE /\ ex' = [ex EXCEPT ![e] = Gone]
            /\ UNCHANGED <<server, journal, jout, jstop, ghosts>>
  /\ UNCHANGED <<connected, dm, stopEvt, stopInHand, budgets>>

FinishStepApply(e) ==
  LET m == ex[e].mach IN
  /\ ex[e].stage \in {"applying", "orphan"}
  /\ IF st = "claimed" /\ sm = m /\ claims = ex[e].seen
       THEN ApplyOutcome(e)
       ELSE /\ ex' = [ex EXCEPT ![e] = Gone]
            /\ UNCHANGED <<server, connected, dm, stopEvt, stopInHand,
                           journal, jout, jstop, ghosts, budgets>>

----------------------------------------------------------------------------

SchedulerTick ==
  LET online1  == [m \in Machines |-> online[m] /\ presenceFresh[m]]
      exited   == phase = "closed" \/ archived
      leftover == exited /\ st \in {"pending", "waiting_quota"}
      st1      == IF leftover THEN "stopped" ELSE st
      sp1      == IF leftover THEN FALSE ELSE stopPending
      stale    == st1 = "claimed" /\ ~fresh /\ (~online1[sm] \/ ~progressed)
      stopIt   == stale /\ exited
      release  == stale /\ ~exited
      st2      == IF stopIt THEN "stopped" ELSE IF release THEN "pending" ELSE st1
      sm2      == IF release THEN NoMachine ELSE sm
      sp2      == IF stopIt THEN FALSE ELSE sp1
      as2      == IF stopIt THEN "none" ELSE archiveStop
      quotaRel == st2 = "waiting_quota" /\ probeDue
      st3      == IF quotaRel THEN "pending" ELSE st2
      sm3      == IF quotaRel THEN NoMachine ELSE sm2
  IN
  /\ <<online1, st3, sm3, sp2, as2>> /= <<online, st, sm, stopPending, archiveStop>>
  /\ online' = online1
  /\ st' = st3 /\ sm' = sm3 /\ stopPending' = sp2 /\ archiveStop' = as2
  /\ holder' = IF release THEN None ELSE holder
  /\ UNCHANGED <<fresh, progressed, probeDue, phase, archived, presenceFresh, home,
                 daemon, ex, staleApply, stopDelivered, budgets>>

ForceStopChiefTurn ==
  /\ st = "claimed" /\ stopPending
  /\ st' = "stopped" /\ stopPending' = FALSE /\ archiveStop' = "none"
  /\ holder' = None
  /\ UNCHANGED <<sm, fresh, progressed, probeDue, phase, archived, online, presenceFresh,
                 home, daemon, ex, staleApply, stopDelivered, budgets>>

----------------------------------------------------------------------------

CloseCard ==
  /\ phase = "open"
  /\ phase' = "closed"
  /\ IF st \in {"pending", "waiting_quota"}
       THEN /\ st' = "stopped" /\ stopPending' = FALSE
            /\ UNCHANGED stopEvt
       ELSE IF st = "claimed"
         THEN /\ stopPending' = TRUE
              /\ stopEvt' = [stopEvt EXCEPT ![sm] = (dm[sm] = "up" /\ connected[sm])]
              /\ UNCHANGED st
         ELSE UNCHANGED <<st, stopPending, stopEvt>>
  /\ UNCHANGED <<sm, fresh, progressed, probeDue, arch, online, presenceFresh, home,
                 connected, dm, stopInHand, journal, jout, jstop,
                 ex, ghosts, budgets>>

ArchiveCard ==
  /\ ~archived
  /\ archived' = TRUE
  /\ IF st \in {"pending", "waiting_quota"}
       THEN /\ st' = "stopped" /\ stopPending' = FALSE
            /\ UNCHANGED <<archiveStop, stopEvt>>
       ELSE IF st = "claimed"
         THEN /\ archiveStop' = "requested" /\ stopPending' = FALSE
              /\ stopEvt' = [stopEvt EXCEPT ![sm] = (dm[sm] = "up" /\ connected[sm])]
              /\ UNCHANGED st
         ELSE UNCHANGED <<st, stopPending, archiveStop, stopEvt>>
  /\ UNCHANGED <<sm, fresh, progressed, probeDue, phase, online, presenceFresh, home,
                 connected, dm, stopInHand, journal, jout, jstop,
                 ex, ghosts, budgets>>

EnqueueAfterArchive ==
  /\ archived /\ st \in Terminal
  /\ enqueues < MaxLateEnqueues
  /\ ~\E e \in ExecIds : ex[e].stage \in Live \cup {"orphan"}
  /\ st' = "pending" /\ sm' = NoMachine /\ stopPending' = FALSE
  /\ enqueues' = enqueues + 1
  /\ UNCHANGED <<fresh, progressed, probeDue, phase, arch, online, presenceFresh, home,
                 daemon, ex, ghosts, claims, partitions, crashes, rebinds>>

DeliverStopFetch(m) ==
  /\ dm[m] = "up" /\ connected[m]
  /\ (stopEvt[m] \/ (st = "claimed" /\ sm = m /\ (stopPending \/ archiveStop = "requested")))
  /\ stopEvt' = [stopEvt EXCEPT ![m] = FALSE]
  /\ IF st = "claimed" /\ sm = m /\ (stopPending \/ archiveStop = "requested")
       THEN /\ stopInHand' = [stopInHand EXCEPT ![m] = TRUE]
            /\ archiveStop' = IF archiveStop = "requested" THEN "acknowledged" ELSE archiveStop
       ELSE UNCHANGED <<stopInHand, archiveStop>>
  /\ UNCHANGED <<st, sm, fresh, progressed, probeDue, phase, stopPending, archived, online,
                 presenceFresh, home, connected, dm, journal, jout, jstop, ex, ghosts, budgets>>

DeliverStopToRun(m) ==
  /\ stopInHand[m]
  /\ stopInHand' = [stopInHand EXCEPT ![m] = FALSE]
  /\ stopDelivered' = [stopDelivered EXCEPT ![m] = TRUE]
  /\ jstop' = IF journal[m] /= "none" /\ \E e \in ExecIds : ex[e].mach = m /\ ex[e].stage \in Working
                THEN [jstop EXCEPT ![m] = TRUE]
                ELSE jstop
  /\ ex' = [e \in ExecIds |->
              IF ex[e].mach = m /\ ex[e].stage \in Working
                THEN [ex[e] EXCEPT !.halt = TRUE]
                ELSE ex[e]]
  /\ UNCHANGED <<server, connected, dm, stopEvt, journal, jout,
                 holder, staleApply, budgets>>

----------------------------------------------------------------------------

HeartbeatAges ==
  /\ st = "claimed" /\ fresh /\ ~KeepsFresh
  /\ fresh' = FALSE
  /\ UNCHANGED <<st, sm, progressed, probeDue, phase, stopPending, arch, online,
                 presenceFresh, home, daemon, ex, ghosts, budgets>>

PresenceAges(m) ==
  /\ Involved(m)
  /\ presenceFresh[m] /\ ~(dm[m] = "up" /\ connected[m])
  /\ presenceFresh' = [presenceFresh EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<st, sm, fresh, progressed, probeDue, phase, stopPending, arch, online, home,
                 daemon, ex, ghosts, budgets>>

QuotaProbeDue ==
  /\ st = "waiting_quota" /\ ~probeDue
  /\ probeDue' = TRUE
  /\ UNCHANGED <<st, sm, fresh, progressed, phase, stopPending, arch, online,
                 presenceFresh, home, daemon, ex, ghosts, budgets>>

MarkPresence(m) ==
  /\ Involved(m)
  /\ dm[m] = "up" /\ connected[m]
  /\ ~(online[m] /\ presenceFresh[m])
  /\ online' = [online EXCEPT ![m] = TRUE]
  /\ presenceFresh' = [presenceFresh EXCEPT ![m] = TRUE]
  /\ UNCHANGED <<st, sm, fresh, progressed, probeDue, phase, stopPending, arch, home,
                 daemon, ex, ghosts, budgets>>

MachineStreamAbort(m) ==
  /\ Involved(m)
  /\ online[m]
  /\ online' = [online EXCEPT ![m] = FALSE]
  /\ stopEvt' = [stopEvt EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<st, sm, fresh, progressed, probeDue, phase, stopPending, arch, presenceFresh, home,
                 connected, dm, stopInHand, journal, jout, jstop, ex, ghosts, budgets>>

Partition(m) ==
  /\ Involved(m)
  /\ connected[m] /\ partitions < MaxPartitions
  /\ connected' = [connected EXCEPT ![m] = FALSE]
  /\ stopEvt' = [stopEvt EXCEPT ![m] = FALSE]
  /\ partitions' = partitions + 1
  /\ UNCHANGED <<server, dm, stopInHand, journal, jout, jstop, ex, ghosts,
                 claims, crashes, rebinds, enqueues>>

Reconnect(m) ==
  /\ Involved(m)
  /\ ~connected[m]
  /\ connected' = [connected EXCEPT ![m] = TRUE]
  /\ UNCHANGED <<server, dm, stopEvt, stopInHand, journal, jout, jstop, ex,
                 ghosts, budgets>>

DaemonCrash(m) ==
  /\ Involved(m)
  /\ dm[m] /= "down" /\ crashes < MaxCrashes
  /\ dm' = [dm EXCEPT ![m] = "down"]
  /\ ex' = [e \in ExecIds |->
              IF ex[e].mach /= m THEN ex[e]
              ELSE IF ex[e].stage \in {"preparing", "running", "reporting"} THEN Gone
              ELSE IF ex[e].stage = "applying" THEN [ex[e] EXCEPT !.stage = "orphan"]
              ELSE ex[e]]
  /\ stopEvt' = [stopEvt EXCEPT ![m] = FALSE]
  /\ stopInHand' = [stopInHand EXCEPT ![m] = FALSE]
  /\ crashes' = crashes + 1
  /\ UNCHANGED <<server, connected, journal, jout, jstop, ghosts, claims, partitions,
                 rebinds, enqueues>>

DaemonStartRecover(m) ==
  /\ Involved(m)
  /\ dm[m] = "down" /\ connected[m]
  /\ online' = [online EXCEPT ![m] = TRUE]
  /\ presenceFresh' = [presenceFresh EXCEPT ![m] = TRUE]
  /\ IF st = "claimed" /\ sm = m
       THEN IF journal[m] = "none"
              THEN /\ st' = SettledAs("failed") /\ stopPending' = FALSE /\ holder' = None
                   /\ archiveStop' = "none"
                   /\ dm' = [dm EXCEPT ![m] = "up"]
                   /\ UNCHANGED ex
              ELSE /\ FreeIds /= {}
                   /\ LET e == NextId IN
                        /\ ex' = [ex EXCEPT ![e] =
                                    IF journal[m] = "awaiting"
                                      THEN NewExec(m, "reporting", jout[m])
                                      ELSE [NewExec(m, "preparing", "none") EXCEPT !.halt = jstop[m]]]
                        /\ holder' = e
                   /\ dm' = [dm EXCEPT ![m] = "recovering"]
                   /\ UNCHANGED <<st, stopPending, archiveStop>>
       ELSE /\ dm' = [dm EXCEPT ![m] = "up"]
            /\ UNCHANGED <<st, stopPending, archiveStop, ex, holder>>
  /\ UNCHANGED <<sm, fresh, progressed, probeDue, phase, archived, home,
                 connected, stopEvt, stopInHand, journal, jout, jstop,
                 staleApply, stopDelivered, budgets>>

DaemonRecoverDone(m) ==
  /\ dm[m] = "recovering"
  /\ ~\E e \in ExecIds : ex[e].mach = m /\ ex[e].stage \in Live
  /\ dm' = [dm EXCEPT ![m] = "up"]
  /\ UNCHANGED <<server, connected, stopEvt, stopInHand, journal, jout, jstop,
                 ex, ghosts, budgets>>

RebindHomeMachine(m) ==
  /\ rebinds < MaxRebinds /\ m /= home
  /\ home' = m
  /\ rebinds' = rebinds + 1
  /\ UNCHANGED <<st, sm, fresh, progressed, probeDue, phase, stopPending, arch, online,
                 presenceFresh, daemon, ex, ghosts, claims, partitions, crashes, enqueues>>

----------------------------------------------------------------------------

Next ==
  \/ \E m \in Machines :
       \/ TryClaim(m) \/ TryClaimResponseLost(m)
       \/ DeliverStopFetch(m) \/ DeliverStopToRun(m)
       \/ PresenceAges(m) \/ MarkPresence(m) \/ MachineStreamAbort(m)
       \/ Partition(m) \/ Reconnect(m)
       \/ DaemonCrash(m) \/ DaemonStartRecover(m) \/ DaemonRecoverDone(m)
       \/ RebindHomeMachine(m)
  \/ \E e \in ExecIds :
       \/ StartSession(e) \/ HeartbeatStep(e) \/ HeartbeatRefused(e) \/ FinishSession(e)
       \/ FinishStepOwnedCheck(e) \/ FinishStepApply(e)
  \/ SchedulerTick \/ ForceStopChiefTurn \/ CloseCard \/ ArchiveCard \/ EnqueueAfterArchive
  \/ HeartbeatAges \/ QuotaProbeDue

Spec == Init /\ [][Next]_vars

StateView ==
  <<st, sm,
    IF st = "claimed" THEN <<fresh, progressed>> ELSE <<>>,
    IF st = "waiting_quota" THEN probeDue ELSE FALSE,
    phase, stopPending, archived, archiveStop, online, presenceFresh, home,
    connected, dm, stopEvt, stopInHand, journal,
    [m \in Machines |-> IF journal[m] = "awaiting" THEN jout[m] ELSE "none"], jstop,
    ex, ghosts, budgets>>

----------------------------------------------------------------------------

SingleExecutorPerMachine ==
  \A m \in Machines :
    Cardinality({e \in ExecIds : ex[e].mach = m /\ ex[e].stage \in Working}) <= 1

OnlyHolderResultApplied == ~staleApply

NoClaimAfterClose ==
  [][phase = "closed" => ~(st /= "claimed" /\ st' = "claimed")]_vars

AcceptedStopReachesWorkers ==
  \A m \in Machines :
    stopDelivered[m] =>
      \A e \in ExecIds : (ex[e].mach = m /\ ex[e].stage \in Working) => ex[e].halt

ArchivedNeverClaimed ==
  [][archived => ~(st /= "claimed" /\ st' = "claimed")]_vars

ArchivedStopSettles ==
  [][(archived /\ st = "claimed") => st' \in {"claimed", "stopped"}]_vars

ArchiveFlagMatchesStep ==
  /\ (archived /\ st = "claimed") => archiveStop /= "none"
  /\ archiveStop /= "none" => (archived /\ st = "claimed")

=============================================================================
