---- MODULE CrossMachineIdentityCooldown ----
\* Formal state machine for cross-machine shared external identity cooldown
\* keyed by (vendor, normalizedIdentity, quotaGroup) with global clear on renewal:
\*   docs/ops/account-routing-playbook.md
\*   apps/server/src/services/machines/runner-account-eligibility.ts
\*   apps/server/src/services/providers/quota-wait.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "machineLocalCooldownOnly" cooldown stays local to the reporting machine
\*   "vendorWideLeak"           cooldown leaks to another identity or quotaGroup of the same vendor
\*   "staleHoldNeverClears"     renewal clears only the reporting machine, leaving peers stale

EXTENDS Naturals

CONSTANTS Mut

Machines == {"m1", "m2"}
Identities == {"id1", "id2"}
Groups == {"g1", "g2"}
Keys == Identities \X Groups

VARIABLES
  sharedHold,
  machineView,
  missedCrossMachine,
  leakedWide,
  staleAfterRenewal

vars == <<sharedHold, machineView, missedCrossMachine, leakedWide, staleAfterRenewal>>

OtherKey(k) ==
  IF k[1] = "id1" THEN <<"id2", k[2]>> ELSE <<"id1", k[2]>>

Init ==
  /\ sharedHold = [k \in Keys |-> FALSE]
  /\ machineView = [mk \in Machines \X Keys |-> FALSE]
  /\ missedCrossMachine = FALSE
  /\ leakedWide = FALSE
  /\ staleAfterRenewal = FALSE

ReportExhaustion(m, k) ==
  /\ ~sharedHold[k]
  /\ LET leakKey == OtherKey(k)
     IN
     /\ sharedHold' =
          IF Mut = "vendorWideLeak"
            THEN [sharedHold EXCEPT ![k] = TRUE, ![leakKey] = TRUE]
            ELSE [sharedHold EXCEPT ![k] = TRUE]
     /\ machineView' =
          IF Mut = "machineLocalCooldownOnly"
            THEN [machineView EXCEPT ![<<m, k>>] = TRUE]
            ELSE IF Mut = "vendorWideLeak"
              THEN [mk \in Machines \X Keys |-> IF mk[2] = k \/ mk[2] = leakKey THEN TRUE ELSE machineView[mk]]
              ELSE [mk \in Machines \X Keys |-> IF mk[2] = k THEN TRUE ELSE machineView[mk]]
     /\ leakedWide' = (leakedWide \/ (Mut = "vendorWideLeak" /\ ~sharedHold[leakKey]))
     /\ UNCHANGED <<missedCrossMachine, staleAfterRenewal>>

DispatchAttempt(m, k) ==
  /\ ~machineView[<<m, k>>]
  /\ missedCrossMachine' = (missedCrossMachine \/ sharedHold[k])
  /\ UNCHANGED <<sharedHold, machineView, leakedWide, staleAfterRenewal>>

RenewQuota(m, k) ==
  /\ sharedHold[k]
  /\ sharedHold' = [sharedHold EXCEPT ![k] = FALSE]
  /\ machineView' =
       IF Mut = "staleHoldNeverClears"
         THEN [machineView EXCEPT ![<<m, k>>] = FALSE]
         ELSE [mk \in Machines \X Keys |-> IF mk[2] = k THEN FALSE ELSE machineView[mk]]
  /\ staleAfterRenewal' =
       (staleAfterRenewal \/ (\E peer \in Machines : peer # m /\ machineView'[<<peer, k>>]))
  /\ UNCHANGED <<missedCrossMachine, leakedWide>>

Next ==
  \/ \E m \in Machines, k \in Keys : ReportExhaustion(m, k)
  \/ \E m \in Machines, k \in Keys : DispatchAttempt(m, k)
  \/ \E m \in Machines, k \in Keys : RenewQuota(m, k)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ sharedHold \in [Keys -> BOOLEAN]
  /\ machineView \in [Machines \X Keys -> BOOLEAN]
  /\ missedCrossMachine \in BOOLEAN
  /\ leakedWide \in BOOLEAN
  /\ staleAfterRenewal \in BOOLEAN

InvCrossMachineCooldownShared == ~missedCrossMachine
InvCooldownScopedToIdentityAndGroup == ~leakedWide
InvRenewalClearsGlobally == ~staleAfterRenewal
====
