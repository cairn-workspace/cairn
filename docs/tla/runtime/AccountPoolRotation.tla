---- MODULE AccountPoolRotation ----
\* Formal state machine for multi-account subscription pool rotation,
\* quota-group isolation, Coordinator headroom reserve, compaction rerouting,
\* lazy warm_idle sibling switching, anti-thrashing, and CAS pause guards:
\*   docs/ops/account-routing-playbook.md
\*   apps/server/src/services/providers/automatic-account-switch.ts
\*   apps/server/src/services/machines/runner-account-eligibility.ts
\*   apps/server/src/services/coordinator/coordinator-account.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "summarizeOnExhausted"     post-429 summary runs on the exhausted account
\*   "eagerRestartWarmIdle"     switching active account eagerly restarts warm_idle siblings
\*   "allowPingPong"            turn failover revisits tried accounts or exceeds switch cap
\*   "groupHoldLeaksWide"       blocking one quotaGroup blocks unrelated quotaGroups on same account
\*   "ignoreCoordinatorReserve" worker dispatch ignores 85% coordinator headroom reserve
\*   "compactionOverridesPin"   handoff compaction reroutes a manually pinned coordinator session
\*   "switchToPaused"           failover switches a session onto a paused account
\*   "staleActiveOnAutoSwitch"  auto-switch forgets to move activeAcc to next
\*   "ignoreCompactionHysteresis" opportunistic compaction reroute ignores cooldown/advantage guard

EXTENDS Naturals, FiniteSets

CONSTANTS Mut

Accounts == {"a1", "a2"}
Groups == {"g1", "g2"}
MaxSwitchesPerTurn == 2

VARIABLES
  activeAcc,
  coordAcc,
  coordPinned,
  workerAcc,
  warmIdleAcc,
  warmIdlePendingSwitch,
  paused,
  groupBlocked,
  atReserve,
  turnSwitches,
  tried,
  summarizedOnExhausted,
  eagerlyRestartedWarmIdle,
  pingPonged,
  groupHoldLeakedWide,
  workerIgnoredReserve,
  compactionOverrodePin,
  switchedToPaused,
  activeAccStaleAfterSwitch,
  compactionIgnoredHysteresis

vars == <<activeAcc, coordAcc, coordPinned, workerAcc, warmIdleAcc,
          warmIdlePendingSwitch, paused, groupBlocked, atReserve,
          turnSwitches, tried, summarizedOnExhausted,
          eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide,
          workerIgnoredReserve, compactionOverrodePin, switchedToPaused,
          activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

OtherAcc(a) == IF a = "a1" THEN "a2" ELSE "a1"
OtherGroup(g) == IF g = "g1" THEN "g2" ELSE "g1"
UsableFor(a, g) == ~paused[a] /\ ~groupBlocked[<<a, g>>]

Init ==
  /\ activeAcc = "a1"
  /\ coordAcc = "a1"
  /\ coordPinned = FALSE
  /\ workerAcc = "a1"
  /\ warmIdleAcc = "a1"
  /\ warmIdlePendingSwitch = FALSE
  /\ paused = [a \in Accounts |-> FALSE]
  /\ groupBlocked = [ag \in Accounts \X Groups |-> FALSE]
  /\ atReserve = [a \in Accounts |-> FALSE]
  /\ turnSwitches = 0
  /\ tried = {"a1"}
  /\ summarizedOnExhausted = FALSE
  /\ eagerlyRestartedWarmIdle = FALSE
  /\ pingPonged = FALSE
  /\ groupHoldLeakedWide = FALSE
  /\ workerIgnoredReserve = FALSE
  /\ compactionOverrodePin = FALSE
  /\ switchedToPaused = FALSE
  /\ activeAccStaleAfterSwitch = FALSE
  /\ compactionIgnoredHysteresis = FALSE

Hit429AndSwitch(a, g) ==
  /\ a = activeAcc
  /\ LET next == OtherAcc(a)
         otherG == OtherGroup(g)
         canSwitchNormal ==
           /\ ~paused[next]
           /\ ~groupBlocked[<<next, g>>]
           /\ next \notin tried
           /\ turnSwitches < MaxSwitchesPerTurn
         canSwitch ==
           IF Mut = "switchToPaused" THEN
             paused[next] /\ ~groupBlocked[<<next, g>>]
           ELSE IF Mut = "allowPingPong" THEN
             ~paused[next] /\ ~groupBlocked[<<next, g>>]
           ELSE canSwitchNormal
     IN
     /\ canSwitch
     /\ groupBlocked' =
          IF Mut = "groupHoldLeaksWide"
            THEN [groupBlocked EXCEPT ![<<a, g>>] = TRUE, ![<<a, otherG>>] = TRUE]
            ELSE [groupBlocked EXCEPT ![<<a, g>>] = TRUE]
     /\ groupHoldLeakedWide' = (groupHoldLeakedWide \/ (Mut = "groupHoldLeaksWide" /\ ~groupBlocked[<<a, otherG>>]))
     /\ activeAcc' = IF Mut = "staleActiveOnAutoSwitch" THEN activeAcc ELSE next
     /\ activeAccStaleAfterSwitch' = (activeAccStaleAfterSwitch \/ (Mut = "staleActiveOnAutoSwitch"))
     /\ workerAcc' = next
     /\ coordAcc' = IF coordPinned THEN coordAcc ELSE next
     /\ warmIdleAcc' = IF Mut = "eagerRestartWarmIdle" /\ warmIdleAcc = a THEN next ELSE warmIdleAcc
     /\ warmIdlePendingSwitch' = IF Mut = "eagerRestartWarmIdle" THEN FALSE ELSE TRUE
     /\ eagerlyRestartedWarmIdle' = (eagerlyRestartedWarmIdle \/ (Mut = "eagerRestartWarmIdle" /\ warmIdleAcc = a))
     /\ summarizedOnExhausted' = (summarizedOnExhausted \/ (Mut = "summarizeOnExhausted"))
     /\ turnSwitches' = IF turnSwitches < 3 THEN turnSwitches + 1 ELSE 3
     /\ tried' = tried \cup {next}
     /\ pingPonged' = (pingPonged \/ (next \in tried) \/ (turnSwitches >= MaxSwitchesPerTurn))
     /\ switchedToPaused' = (switchedToPaused \/ paused[next])
     /\ UNCHANGED <<coordPinned, paused, atReserve, workerIgnoredReserve, compactionOverrodePin, compactionIgnoredHysteresis>>

DispatchWorker(g) ==
  \E a \in Accounts :
    /\ UsableFor(a, g)
    /\ LET nonReservedAlt == \E b \in Accounts : b # a /\ UsableFor(b, g) /\ ~atReserve[b]
       IN
       /\ IF Mut = "ignoreCoordinatorReserve" THEN atReserve[a] /\ nonReservedAlt ELSE ~(atReserve[a] /\ nonReservedAlt)
       /\ workerAcc' = a
       /\ workerIgnoredReserve' = (workerIgnoredReserve \/ (atReserve[a] /\ nonReservedAlt))
       /\ UNCHANGED <<activeAcc, coordAcc, coordPinned, warmIdleAcc, warmIdlePendingSwitch, paused, groupBlocked, atReserve, turnSwitches, tried, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, compactionOverrodePin, switchedToPaused, activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

CoordinatorHandoffCompaction(g) ==
  LET cur == coordAcc
      next == OtherAcc(cur)
      stressed == atReserve[cur] \/ groupBlocked[<<cur, g>>]
  IN
  /\ stressed
  /\ UsableFor(next, g)
  /\ IF Mut = "compactionOverridesPin" THEN coordPinned ELSE ~coordPinned
  /\ coordAcc' = next
  /\ compactionOverrodePin' = (compactionOverrodePin \/ coordPinned)
  /\ compactionIgnoredHysteresis' = (compactionIgnoredHysteresis \/ (Mut = "ignoreCompactionHysteresis"))
  /\ UNCHANGED <<activeAcc, coordPinned, workerAcc, warmIdleAcc, warmIdlePendingSwitch, paused, groupBlocked, atReserve, turnSwitches, tried, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, workerIgnoredReserve, switchedToPaused, activeAccStaleAfterSwitch>>

LazySwitchWarmIdle ==
  /\ warmIdlePendingSwitch
  /\ ~paused[activeAcc]
  /\ warmIdleAcc' = activeAcc
  /\ warmIdlePendingSwitch' = FALSE
  /\ UNCHANGED <<activeAcc, coordAcc, coordPinned, workerAcc, paused, groupBlocked, atReserve, turnSwitches, tried, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, workerIgnoredReserve, compactionOverrodePin, switchedToPaused, activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

TogglePause(a) ==
  /\ paused' = [paused EXCEPT ![a] = ~paused[a]]
  /\ UNCHANGED <<activeAcc, coordAcc, coordPinned, workerAcc, warmIdleAcc, warmIdlePendingSwitch, groupBlocked, atReserve, turnSwitches, tried, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, workerIgnoredReserve, compactionOverrodePin, switchedToPaused, activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

TogglePin ==
  /\ coordPinned' = ~coordPinned
  /\ UNCHANGED <<activeAcc, coordAcc, workerAcc, warmIdleAcc, warmIdlePendingSwitch, paused, groupBlocked, atReserve, turnSwitches, tried, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, workerIgnoredReserve, compactionOverrodePin, switchedToPaused, activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

ToggleReserve(a) ==
  /\ atReserve' = [atReserve EXCEPT ![a] = ~atReserve[a]]
  /\ UNCHANGED <<activeAcc, coordAcc, coordPinned, workerAcc, warmIdleAcc, warmIdlePendingSwitch, paused, groupBlocked, turnSwitches, tried, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, workerIgnoredReserve, compactionOverrodePin, switchedToPaused, activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

ClearGroupBlock(a, g) ==
  /\ groupBlocked[<<a, g>>]
  /\ groupBlocked' = [groupBlocked EXCEPT ![<<a, g>>] = FALSE]
  /\ UNCHANGED <<activeAcc, coordAcc, coordPinned, workerAcc, warmIdleAcc, warmIdlePendingSwitch, paused, atReserve, turnSwitches, tried, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, workerIgnoredReserve, compactionOverrodePin, switchedToPaused, activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

ResetTurn ==
  /\ turnSwitches > 0
  /\ turnSwitches' = 0
  /\ tried' = {activeAcc}
  /\ UNCHANGED <<activeAcc, coordAcc, coordPinned, workerAcc, warmIdleAcc, warmIdlePendingSwitch, paused, groupBlocked, atReserve, summarizedOnExhausted, eagerlyRestartedWarmIdle, pingPonged, groupHoldLeakedWide, workerIgnoredReserve, compactionOverrodePin, switchedToPaused, activeAccStaleAfterSwitch, compactionIgnoredHysteresis>>

Next ==
  \/ \E a \in Accounts, g \in Groups : Hit429AndSwitch(a, g)
  \/ \E g \in Groups : DispatchWorker(g)
  \/ \E g \in Groups : CoordinatorHandoffCompaction(g)
  \/ LazySwitchWarmIdle
  \/ \E a \in Accounts : TogglePause(a)
  \/ TogglePin
  \/ \E a \in Accounts : ToggleReserve(a)
  \/ \E a \in Accounts, g \in Groups : ClearGroupBlock(a, g)
  \/ ResetTurn

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ activeAcc \in Accounts
  /\ coordAcc \in Accounts
  /\ coordPinned \in BOOLEAN
  /\ workerAcc \in Accounts
  /\ warmIdleAcc \in Accounts
  /\ warmIdlePendingSwitch \in BOOLEAN
  /\ paused \in [Accounts -> BOOLEAN]
  /\ groupBlocked \in [Accounts \X Groups -> BOOLEAN]
  /\ atReserve \in [Accounts -> BOOLEAN]
  /\ turnSwitches \in 0..3
  /\ tried \subseteq Accounts
  /\ summarizedOnExhausted \in BOOLEAN
  /\ eagerlyRestartedWarmIdle \in BOOLEAN
  /\ pingPonged \in BOOLEAN
  /\ groupHoldLeakedWide \in BOOLEAN
  /\ workerIgnoredReserve \in BOOLEAN
  /\ compactionOverrodePin \in BOOLEAN
  /\ switchedToPaused \in BOOLEAN
  /\ activeAccStaleAfterSwitch \in BOOLEAN
  /\ compactionIgnoredHysteresis \in BOOLEAN

InvSummaryNeverOnExhausted == ~summarizedOnExhausted
InvNoEagerWarmIdleRestart == ~eagerlyRestartedWarmIdle
InvNoPingPong == ~pingPonged
InvQuotaGroupIsolated == ~groupHoldLeakedWide
InvCoordinatorReserveRespected == ~workerIgnoredReserve
InvCompactionRespectsPin == ~compactionOverrodePin
InvNeverSwitchToPaused == ~switchedToPaused
InvActiveAccountSyncedOnAutoSwitch == ~activeAccStaleAfterSwitch
InvCompactionHysteresisRespected == ~compactionIgnoredHysteresis
====
