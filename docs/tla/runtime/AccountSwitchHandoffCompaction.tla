---- MODULE AccountSwitchHandoffCompaction ----
\* Formal decision model for the single-source role compaction and handoff engine:
\*   packages/shared/src/contracts/compaction-policy.ts (compactionThresholdsForRole)
\*   packages/oar-runtime/src/engine/adapter-helpers.ts (forkOarRuntimeSession)
\*   apps/server/src/runtime/conversations/shadow-compaction.ts
\*   apps/server/src/runtime/conversations/role-compaction.ts
\*   apps/server/src/runtime/coordinator/oar-coordinator-supervisor/compaction.ts
\*   apps/server/src/runtime/oar/worker-compaction.ts
\*   apps/server/src/runtime/oar/oar-session-handoff.ts
\*   packages/oar-runtime/src/adapter.ts
\*
\* Coordinator and Worker share one zero-blocking shadow compaction model:
\* Coordinator prefers Path 1 (fork via forkOarRuntimeSession with warm KV cache)
\* and falls back to Path 2 (shadow/server summarizer); Worker runs Path 2.
\* Neither path blocks the live main session or drops concurrent incremental turns.
\* Mut selects negative controls:
\*   "summarizeOnExhausted"      runs summary on the exhausted old worker account
\*   "lightPromptOnCold"         sends light continue prompt on cold/fresh open
\*   "lightPromptWithFollowup"   sends light continue prompt when owner follow-up queued
\*   "dropIncrementalTurns"      swaps without appending incremental turns
\*   "swapWhileBusy"             applies shadow swap while a turn is in flight
\*   "blockMainOnFork"           locks the main session during shadow/fork compaction

EXTENDS Naturals

CONSTANT Mut

Roles == {"coordinator", "worker"}
Phases == {"init", "preparing", "ready", "applied", "done"}
Triggers == {"context_threshold"}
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
  sameNative,
  hasFollowup,
  lightSent,
  summarizedOnOldWorker

vars == <<phase, role, trigger, forkMode, mainBlocked, turnBusy, incrementalArrived,
          incrementalIncluded, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

TypeOK ==
  /\ phase \in Phases
  /\ role \in Roles
  /\ trigger \in Triggers
  /\ forkMode \in ForkModes
  /\ mainBlocked \in BOOLEAN
  /\ turnBusy \in BOOLEAN
  /\ incrementalArrived \in BOOLEAN
  /\ incrementalIncluded \in BOOLEAN
  /\ sameNative \in BOOLEAN
  /\ hasFollowup \in BOOLEAN
  /\ lightSent \in BOOLEAN
  /\ summarizedOnOldWorker \in BOOLEAN

Init ==
  /\ \E r \in Roles, t \in Triggers :
       /\ role = r
       /\ trigger = t
  /\ phase = "init"
  /\ forkMode = "none"
  /\ mainBlocked = FALSE
  /\ turnBusy = TRUE
  /\ incrementalArrived = FALSE
  /\ incrementalIncluded = FALSE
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
       /\ phase' = "preparing"
       /\ UNCHANGED <<role, turnBusy, incrementalArrived, incrementalIncluded, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

ConcurrentTurnFinishes ==
  /\ phase \in {"preparing", "ready"}
  /\ mainBlocked = FALSE
  /\ incrementalArrived = FALSE
  /\ incrementalArrived' = TRUE
  /\ turnBusy' = FALSE
  /\ UNCHANGED <<phase, role, trigger, forkMode, mainBlocked, incrementalIncluded, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

NextTurnStarts ==
  /\ phase \in {"preparing", "ready"}
  /\ mainBlocked = FALSE
  /\ turnBusy' = TRUE
  /\ UNCHANGED <<phase, role, trigger, forkMode, mainBlocked, incrementalArrived, incrementalIncluded, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

ShadowReady ==
  /\ phase = "preparing"
  /\ phase' = "ready"
  /\ summarizedOnOldWorker' = (Mut = "summarizeOnExhausted")
  /\ UNCHANGED <<role, trigger, forkMode, mainBlocked, turnBusy, incrementalArrived, incrementalIncluded, sameNative, hasFollowup, lightSent>>

ApplyShadow ==
  /\ phase = "ready"
  /\ (turnBusy = FALSE \/ Mut = "swapWhileBusy")
  /\ phase' = "applied"
  /\ incrementalIncluded' = (Mut /= "dropIncrementalTurns")
  /\ UNCHANGED <<role, trigger, forkMode, mainBlocked, turnBusy, incrementalArrived, sameNative, hasFollowup, lightSent, summarizedOnOldWorker>>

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
       /\ UNCHANGED <<role, trigger, mainBlocked, turnBusy, incrementalArrived, incrementalIncluded>>

Next == PrepareShadow \/ ConcurrentTurnFinishes \/ NextTurnStarts \/ ShadowReady \/ ApplyShadow \/ AccountSwitch
Spec == Init /\ [][Next]_vars

InvNoSummaryOnExhaustedWorker == summarizedOnOldWorker = FALSE
InvLightPromptOnlyOnNativeResume == (lightSent => (sameNative /\ phase = "done"))
InvOwnerFollowupNeverDropped == (hasFollowup => ~lightSent)
InvIncrementalTurnsPreserved == (phase = "applied" /\ incrementalArrived => incrementalIncluded)
InvSwapOnlyWhenIdle == (phase = "applied" => ~turnBusy)
InvMainNeverBlocked == mainBlocked = FALSE

=============================================================================
