---- MODULE AccountSwitchHandoffCompaction ----
\* Formal decision model for the single-source role compaction and handoff engine:
\*   packages/shared/src/compaction-policy.ts (compactionThresholdsForRole)
\*   packages/oar-runtime/src/engine/adapter-helpers.ts (forkOarRuntimeSession)
\*   apps/server/src/runtime/conversations/shadow-compaction.ts
\*   apps/server/src/runtime/conversations/role-compaction.ts
\*   apps/server/src/services/coordinator/oar-coordinator-supervisor/compaction.ts
\*   apps/server/src/services/oar/worker-compaction.ts
\*   apps/server/src/services/oar/oar-session-handoff.ts
\*   packages/oar-runtime/src/adapter.ts
\*
\* Coordinator and Worker share one zero-blocking Fork-first shadow compaction model:
\* Path 1 forks via forkOarRuntimeSession (warm KV cache); Path 2 falls back to a
\* shadow/server summarizer on fork_unsupported or exhausted/switched accounts.
\* Neither path blocks the live main session or drops concurrent incremental turns.
\* Mut selects negative controls:
\*   "summarizeOnExhausted"      runs summary on the exhausted old worker account
\*   "lightPromptOnCold"         sends light continue prompt on cold/fresh open
\*   "lightPromptWithFollowup"   sends light continue prompt when owner follow-up queued
\*   "dropIncrementalTurns"      swaps without appending incremental turns
\*   "disableWorkerIdleTtl"         turns off idle_pre_ttl for awaiting-human Worker
\*   "armIdleTtlForCompletedWorker" arms idle_pre_ttl for completed warm_idle Worker
\*   "swapWhileBusy"             applies shadow swap while a turn is in flight
\*   "blockMainOnFork"           locks the main session during shadow/fork compaction

EXTENDS Naturals

CONSTANT Mut

Roles == {"coordinator", "worker"}
Phases == {"init", "preparing", "ready", "applied", "done"}
Triggers == {"context_threshold", "idle_pre_ttl"}
ForkModes == {"none", "path1_fork", "path2_shadow"}

VARIABLES
  phase,
  role,
  trigger,
  forkMode,
  mainBlocked,
  turnBusy,
  incrementalArrived,
  incrementalIncluded,
  workerAwaitingHuman,
  workerIdleTtlEnabled,
  sameNative,
  hasFollowup,
  lightSent,
  summarizedOnOldWorker

vars == <<phase, role, trigger, forkMode, mainBlocked, turnBusy, incrementalArrived,
          incrementalIncluded, workerAwaitingHuman, workerIdleTtlEnabled, sameNative, hasFollowup,
          lightSent, summarizedOnOldWorker>>

TypeOK ==
  /\ phase \in Phases
  /\ role \in Roles
  /\ trigger \in Triggers
  /\ forkMode \in ForkModes
  /\ mainBlocked \in BOOLEAN
  /\ turnBusy \in BOOLEAN
  /\ incrementalArrived \in BOOLEAN
  /\ incrementalIncluded \in BOOLEAN
  /\ workerAwaitingHuman \in BOOLEAN
  /\ workerIdleTtlEnabled \in BOOLEAN
  /\ sameNative \in BOOLEAN
  /\ hasFollowup \in BOOLEAN
  /\ lightSent \in BOOLEAN
  /\ summarizedOnOldWorker \in BOOLEAN

Init ==
  /\ \E r \in Roles, t \in Triggers, awaiting \in BOOLEAN :
       /\ role = r
       /\ trigger = t
       /\ workerAwaitingHuman = awaiting
  /\ phase = "init"
  /\ forkMode = "none"
  /\ mainBlocked = FALSE
  /\ turnBusy = TRUE
  /\ incrementalArrived = FALSE
  /\ incrementalIncluded = FALSE
  /\ workerIdleTtlEnabled = (IF role = "worker" THEN workerAwaitingHuman ELSE TRUE)
  /\ sameNative = FALSE
  /\ hasFollowup = FALSE
  /\ lightSent = FALSE
  /\ summarizedOnOldWorker = FALSE

PrepareShadow ==
  /\ phase = "init"
  /\ \E t \in Triggers, fm \in {"path1_fork", "path2_shadow"} :
       /\ trigger' = t
       /\ forkMode' = fm
       /\ mainBlocked' = (Mut = "blockMainOnFork")
       /\ workerIdleTtlEnabled' =
            IF role = "worker" THEN
              IF Mut = "disableWorkerIdleTtl" THEN FALSE
              ELSE IF Mut = "armIdleTtlForCompletedWorker" THEN TRUE
              ELSE workerAwaitingHuman
            ELSE TRUE
       /\ phase' = "preparing"
       /\ UNCHANGED <<role, turnBusy, incrementalArrived, incrementalIncluded, workerAwaitingHuman, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

ConcurrentTurnFinishes ==
  /\ phase \in {"preparing", "ready"}
  /\ mainBlocked = FALSE
  /\ incrementalArrived = FALSE
  /\ incrementalArrived' = TRUE
  /\ turnBusy' = FALSE
  /\ UNCHANGED <<phase, role, trigger, forkMode, mainBlocked, incrementalIncluded, workerAwaitingHuman, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

NextTurnStarts ==
  /\ phase \in {"preparing", "ready"}
  /\ mainBlocked = FALSE
  /\ turnBusy' = TRUE
  /\ UNCHANGED <<phase, role, trigger, forkMode, mainBlocked, incrementalArrived, incrementalIncluded, workerAwaitingHuman, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

ShadowReady ==
  /\ phase = "preparing"
  /\ phase' = "ready"
  /\ summarizedOnOldWorker' = (Mut = "summarizeOnExhausted")
  /\ UNCHANGED <<role, trigger, forkMode, mainBlocked, turnBusy, incrementalArrived, incrementalIncluded, workerAwaitingHuman, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent>>

ApplyShadow ==
  /\ phase = "ready"
  /\ (turnBusy = FALSE \/ Mut = "swapWhileBusy")
  /\ phase' = "applied"
  /\ incrementalIncluded' = (Mut /= "dropIncrementalTurns")
  /\ UNCHANGED <<role, trigger, forkMode, mainBlocked, turnBusy, incrementalArrived, workerAwaitingHuman, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

AccountSwitch ==
  /\ phase = "init"
  /\ \E sn \in BOOLEAN, f \in BOOLEAN :
       LET effSameNative == IF Mut = "lightPromptOnCold" THEN FALSE ELSE sn
           effFollowup == IF Mut = "lightPromptWithFollowup" THEN TRUE ELSE f
           effLight ==
             IF Mut = "lightPromptOnCold" \/ Mut = "lightPromptWithFollowup" THEN TRUE
             ELSE (effSameNative /\ ~effFollowup)
       IN
       /\ phase' = "done"
       /\ forkMode' = "path2_shadow"
       /\ sameNative' = effSameNative
       /\ hasFollowup' = effFollowup
       /\ lightSent' = effLight
       /\ summarizedOnOldWorker' = (Mut = "summarizeOnExhausted")
       /\ UNCHANGED <<role, trigger, mainBlocked, turnBusy, incrementalArrived, incrementalIncluded, workerAwaitingHuman, workerIdleTtlEnabled>>

Next == PrepareShadow \/ ConcurrentTurnFinishes \/ NextTurnStarts \/ ShadowReady \/ ApplyShadow \/ AccountSwitch
Spec == Init /\ [][Next]_vars

InvNoSummaryOnExhaustedWorker == summarizedOnOldWorker = FALSE
InvLightPromptOnlyOnNativeResume == (lightSent => (sameNative /\ phase = "done"))
InvOwnerFollowupNeverDropped == (hasFollowup => ~lightSent)
InvIncrementalTurnsPreserved == (phase = "applied" /\ incrementalArrived => incrementalIncluded)
InvSwapOnlyWhenIdle == (phase = "applied" => ~turnBusy)
InvWorkerIdlePreTtlEnabled == (role = "worker" => workerIdleTtlEnabled = workerAwaitingHuman)
InvMainNeverBlocked == mainBlocked = FALSE

=============================================================================
