---- MODULE AccountSwitchHandoffCompaction ----
\* Formal decision model for the single-source role compaction and handoff engine:
\*   packages/shared/src/compaction-policy.ts (compactionThresholdsForRole)
\*   apps/server/src/services/conversations/shadow-compaction.ts
\*   apps/server/src/services/conversations/role-compaction.ts
\*   apps/server/src/services/oar/worker-compaction.ts
\*   apps/server/src/services/oar/oar-session-handoff.ts
\*   packages/oar-runtime/src/adapter.ts
\*
\* There are no `direct` / `resume_then_idle_compact` / `summary` tiers. Roles share
\* one shadow slot lifecycle, one summary channel on healthy server-side model,
\* incremental-turn capture, and one native-resume continue prompt. Mut selects
\* negative controls:
\*   "summarizeOnExhausted"      runs summary on the exhausted old worker account
\*   "lightPromptOnCold"         sends light continue prompt on cold/fresh open
\*   "lightPromptWithFollowup"   sends light continue prompt when owner follow-up queued
\*   "dropIncrementalTurns"      swaps without appending incremental turns
\*   "disableWorkerIdleTtl"      turns off idle_pre_ttl for Worker
\*   "swapWhileBusy"             applies shadow swap while a turn is in flight

EXTENDS Naturals

CONSTANT Mut

Roles == {"coordinator", "worker"}
Phases == {"init", "preparing", "ready", "applied", "done"}
Triggers == {"context_threshold", "idle_pre_ttl"}

VARIABLES
  phase,
  role,
  trigger,
  turnBusy,
  incrementalArrived,
  incrementalIncluded,
  workerIdleTtlEnabled,
  sameNative,
  hasFollowup,
  lightSent,
  summarizedOnOldWorker

vars == <<phase, role, trigger, turnBusy, incrementalArrived, incrementalIncluded,
          workerIdleTtlEnabled, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

TypeOK ==
  /\ phase \in Phases
  /\ role \in Roles
  /\ trigger \in Triggers
  /\ turnBusy \in BOOLEAN
  /\ incrementalArrived \in BOOLEAN
  /\ incrementalIncluded \in BOOLEAN
  /\ workerIdleTtlEnabled \in BOOLEAN
  /\ sameNative \in BOOLEAN
  /\ hasFollowup \in BOOLEAN
  /\ lightSent \in BOOLEAN
  /\ summarizedOnOldWorker \in BOOLEAN

Init ==
  /\ \E r \in Roles, t \in Triggers :
       /\ role = r
       /\ trigger = t
  /\ phase = "init" 
  /\ turnBusy = TRUE
  /\ incrementalArrived = FALSE
  /\ incrementalIncluded = FALSE
  /\ workerIdleTtlEnabled = TRUE
  /\ sameNative = FALSE
  /\ hasFollowup = FALSE
  /\ lightSent = FALSE
  /\ summarizedOnOldWorker = FALSE

\* Shadow preparation runs in the background while the session's turn may keep running.
PrepareShadow ==
  /\ phase = "init"
  /\ \E t \in Triggers :
       LET effectiveTrigger == IF Mut = "disableWorkerIdleTtl" THEN "idle_pre_ttl" ELSE t
           idleAllowed == IF Mut = "disableWorkerIdleTtl" /\ role = "worker" THEN FALSE ELSE TRUE
       IN
       /\ (effectiveTrigger = "context_threshold" \/ idleAllowed = TRUE)
       /\ trigger' = effectiveTrigger
       /\ workerIdleTtlEnabled' = (IF Mut = "disableWorkerIdleTtl" /\ role = "worker" THEN FALSE ELSE TRUE)
       /\ phase' = "preparing"
       /\ UNCHANGED <<turnBusy, incrementalArrived, incrementalIncluded, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

ConcurrentTurnFinishes ==
  /\ phase \in {"preparing", "ready"}
  /\ incrementalArrived = FALSE
  /\ incrementalArrived' = TRUE
  /\ turnBusy' = FALSE
  /\ UNCHANGED <<phase, role, trigger, incrementalIncluded, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

NextTurnStarts ==
  /\ phase \in {"preparing", "ready"}
  /\ turnBusy' = TRUE
  /\ UNCHANGED <<phase, role, trigger, incrementalArrived, incrementalIncluded, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

ShadowReady ==
  /\ phase = "preparing"
  /\ phase' = "ready"
  /\ summarizedOnOldWorker' = (Mut = "summarizeOnExhausted")
  /\ UNCHANGED <<role, trigger, turnBusy, incrementalArrived, incrementalIncluded, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent>>

ApplyShadow ==
  /\ phase = "ready"
  /\ (turnBusy = FALSE \/ Mut = "swapWhileBusy")
  /\ phase' = "applied"
  /\ incrementalIncluded' = (Mut /= "dropIncrementalTurns")
  /\ UNCHANGED <<role, trigger, turnBusy, incrementalArrived, workerIdleTtlEnabled, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

\* Account switch path: summary never runs on the exhausted old worker account;
\* native resume uses the one continue prompt only when no owner follow-up is queued.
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
       /\ sameNative' = effSameNative
       /\ hasFollowup' = effFollowup
       /\ lightSent' = effLight
       /\ summarizedOnOldWorker' = (Mut = "summarizeOnExhausted")
       /\ UNCHANGED <<role, trigger, turnBusy, incrementalArrived, incrementalIncluded, workerIdleTtlEnabled>>

Next == PrepareShadow \/ ConcurrentTurnFinishes \/ NextTurnStarts \/ ShadowReady \/ ApplyShadow \/ AccountSwitch
Spec == Init /\ [][Next]_vars

InvNoSummaryOnExhaustedWorker == summarizedOnOldWorker = FALSE
InvLightPromptOnlyOnNativeResume == (lightSent => (sameNative /\ phase = "done"))
InvOwnerFollowupNeverDropped == (hasFollowup => ~lightSent)
InvIncrementalTurnsPreserved == (phase = "applied" /\ incrementalArrived => incrementalIncluded)
InvSwapOnlyWhenIdle == (phase = "applied" => ~turnBusy)
InvWorkerIdlePreTtlEnabled == (role = "worker" => workerIdleTtlEnabled = TRUE)

=============================================================================
