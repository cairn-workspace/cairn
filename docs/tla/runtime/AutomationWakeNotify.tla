---- MODULE AutomationWakeNotify ----
EXTENDS Naturals, FiniteSets

(*
 * Models deterministic server pre-check, live snapshot injection, and the
 * default-silent notify_owner tool contract for scheduled automation wakes.
 *
 * Mut selects a negative control (baseline: "none"):
 *   - "skipPreCheck": triggers an LLM wake even when liveDigest = lastCheckedDigest.
 *   - "proseLeaksToOwner": surfaces plain assistant prose without notify_owner.
 *   - "noDedupe": skips dedupeKey cooldown and delivers duplicate owner notices.
 *)
CONSTANT Mut

Digests == {"d1", "d2"}
Keys == {"k1", "k2"}
MaxTicks == 4
MaxOwnerMsgs == 3

VARIABLES
  tick,
  liveDigest,
  lastCheckedDigest,
  wakeState,
  wakeSnapshotDigest,
  wakeSawUnchanged,
  ownerMessages,
  proseLeaked,
  seenKeys,
  duplicateDelivered

vars == <<
  tick,
  liveDigest,
  lastCheckedDigest,
  wakeState,
  wakeSnapshotDigest,
  wakeSawUnchanged,
  ownerMessages,
  proseLeaked,
  seenKeys,
  duplicateDelivered
>>

Init ==
  /\ tick = 0
  /\ liveDigest = "d1"
  /\ lastCheckedDigest = "d1"
  /\ wakeState = "idle"
  /\ wakeSnapshotDigest = "d1"
  /\ wakeSawUnchanged = FALSE
  /\ ownerMessages = 0
  /\ proseLeaked = FALSE
  /\ seenKeys = {}
  /\ duplicateDelivered = FALSE

AdvanceLiveDigest(d) ==
  /\ tick < MaxTicks
  /\ wakeState = "idle"
  /\ d /= liveDigest
  /\ liveDigest' = d
  /\ tick' = tick + 1
  /\ UNCHANGED <<lastCheckedDigest, wakeState, wakeSnapshotDigest, wakeSawUnchanged, ownerMessages, proseLeaked, seenKeys, duplicateDelivered>>

PreCheckAndWake ==
  /\ tick < MaxTicks
  /\ wakeState = "idle"
  /\ LET unchanged == liveDigest = lastCheckedDigest
     IN /\ (~unchanged \/ Mut = "skipPreCheck")
        /\ wakeState' = "running"
        /\ wakeSnapshotDigest' = liveDigest
        /\ wakeSawUnchanged' = (wakeSawUnchanged \/ unchanged)
        /\ lastCheckedDigest' = liveDigest
        /\ tick' = tick + 1
        /\ UNCHANGED <<liveDigest, ownerMessages, proseLeaked, seenKeys, duplicateDelivered>>

EmitProseOnly ==
  /\ wakeState = "running"
  /\ ownerMessages < MaxOwnerMsgs
  /\ wakeState' = "idle"
  /\ IF Mut = "proseLeaksToOwner"
     THEN /\ ownerMessages' = ownerMessages + 1
          /\ proseLeaked' = TRUE
     ELSE /\ UNCHANGED <<ownerMessages, proseLeaked>>
  /\ UNCHANGED <<tick, liveDigest, lastCheckedDigest, wakeSnapshotDigest, wakeSawUnchanged, seenKeys, duplicateDelivered>>

CallNotifyOwner(k) ==
  /\ wakeState = "running"
  /\ ownerMessages < MaxOwnerMsgs
  /\ wakeState' = "idle"
  /\ LET isDup == k \in seenKeys
     IN IF ~isDup \/ Mut = "noDedupe"
        THEN /\ ownerMessages' = ownerMessages + 1
             /\ seenKeys' = seenKeys \cup {k}
             /\ duplicateDelivered' = (duplicateDelivered \/ isDup)
        ELSE UNCHANGED <<ownerMessages, seenKeys, duplicateDelivered>>
  /\ UNCHANGED <<tick, liveDigest, lastCheckedDigest, wakeSnapshotDigest, wakeSawUnchanged, proseLeaked>>

Next ==
  \/ \E d \in Digests : AdvanceLiveDigest(d)
  \/ PreCheckAndWake
  \/ EmitProseOnly
  \/ \E k \in Keys : CallNotifyOwner(k)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ tick \in 0..MaxTicks
  /\ liveDigest \in Digests
  /\ lastCheckedDigest \in Digests
  /\ wakeState \in {"idle", "running"}
  /\ wakeSnapshotDigest \in Digests
  /\ wakeSawUnchanged \in BOOLEAN
  /\ ownerMessages \in 0..MaxOwnerMsgs
  /\ proseLeaked \in BOOLEAN
  /\ seenKeys \subseteq Keys
  /\ duplicateDelivered \in BOOLEAN

NoUnchangedWake ==
  ~wakeSawUnchanged

NoProseLeakToOwner ==
  ~proseLeaked

NoDuplicateOwnerNotify ==
  ~duplicateDelivered
====
