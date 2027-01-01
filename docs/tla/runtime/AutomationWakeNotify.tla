---- MODULE AutomationWakeNotify ----
EXTENDS Naturals, FiniteSets

(*
 * Models deterministic server pre-check, live snapshot injection, busy-wait
 * coalescing for repeating schedules, and the default-silent notify_owner
 * tool contract for scheduled automation wakes.
 *
 * Mut selects a negative control (baseline: "none"):
 *   - "skipPreCheck": triggers an LLM wake even when liveDigest = lastCheckedDigest.
 *   - "proseLeaksToOwner": surfaces plain assistant prose without notify_owner.
 *   - "noDedupe": skips dedupeKey cooldown and delivers duplicate owner notices.
 *   - "dropWhenBusy": drops a repeating due run while the conversation is busy.
 *   - "burstMissed": queues multiple catch-up runs instead of coalescing missed ticks into one.
 *   - "failedCountsAsSeen": a wake that failed keeps its digest as checked, so
 *     the retry is skipped as "nothing changed" and the change is never seen.
 *)
CONSTANT Mut

Digests == {"d1", "d2"}
Keys == {"k1", "k2"}
MaxTicks == 4
MaxOwnerMsgs == 3
MaxPending == 2
MaxFailures == 1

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
  duplicateDelivered,
  convBusy,
  pendingDueCount,
  droppedWhileBusy,
  digestBeforeWake,
  seenDigest,
  failures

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
  duplicateDelivered,
  convBusy,
  pendingDueCount,
  droppedWhileBusy,
  digestBeforeWake,
  seenDigest,
  failures
>>

failVars == <<digestBeforeWake, seenDigest, failures>>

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
  /\ convBusy = FALSE
  /\ pendingDueCount = 0
  /\ droppedWhileBusy = FALSE
  /\ digestBeforeWake = "d1"
  /\ seenDigest = "d1"
  /\ failures = 0

AdvanceLiveDigest(d) ==
  /\ tick < MaxTicks
  /\ wakeState = "idle"
  /\ d /= liveDigest
  /\ liveDigest' = d
  /\ tick' = tick + 1
  /\ UNCHANGED <<lastCheckedDigest, wakeState, wakeSnapshotDigest, wakeSawUnchanged, ownerMessages, proseLeaked, seenKeys, duplicateDelivered, convBusy, pendingDueCount, droppedWhileBusy, failVars>>

StartConversationTurn ==
  /\ ~convBusy
  /\ wakeState = "idle"
  /\ convBusy' = TRUE
  /\ UNCHANGED <<tick, liveDigest, lastCheckedDigest, wakeState, wakeSnapshotDigest, wakeSawUnchanged, ownerMessages, proseLeaked, seenKeys, duplicateDelivered, pendingDueCount, droppedWhileBusy, failVars>>

FinishConversationTurn ==
  /\ convBusy
  /\ convBusy' = FALSE
  /\ UNCHANGED <<tick, liveDigest, lastCheckedDigest, wakeState, wakeSnapshotDigest, wakeSawUnchanged, ownerMessages, proseLeaked, seenKeys, duplicateDelivered, pendingDueCount, droppedWhileBusy, failVars>>

ScheduleDueWhileBusy ==
  /\ tick < MaxTicks
  /\ convBusy
  /\ wakeState = "idle"
  /\ tick' = tick + 1
  /\ IF Mut = "dropWhenBusy"
     THEN /\ droppedWhileBusy' = TRUE
          /\ UNCHANGED pendingDueCount
     ELSE IF Mut = "burstMissed"
     THEN /\ pendingDueCount' = IF pendingDueCount < MaxPending THEN pendingDueCount + 1 ELSE MaxPending
          /\ UNCHANGED droppedWhileBusy
     ELSE /\ pendingDueCount' = 1
          /\ UNCHANGED droppedWhileBusy
  /\ UNCHANGED <<liveDigest, lastCheckedDigest, wakeState, wakeSnapshotDigest, wakeSawUnchanged, ownerMessages, proseLeaked, seenKeys, duplicateDelivered, convBusy, failVars>>

PreCheckAndWake ==
  /\ tick < MaxTicks
  /\ ~convBusy
  /\ wakeState = "idle"
  /\ LET unchanged == liveDigest = lastCheckedDigest
     IN /\ (~unchanged \/ Mut = "skipPreCheck")
        /\ wakeState' = "running"
        /\ wakeSnapshotDigest' = liveDigest
        /\ wakeSawUnchanged' = (wakeSawUnchanged \/ unchanged)
        /\ lastCheckedDigest' = liveDigest
        /\ pendingDueCount' = IF pendingDueCount > 0 THEN pendingDueCount - 1 ELSE 0
        /\ tick' = tick + 1
        /\ digestBeforeWake' = lastCheckedDigest
        /\ UNCHANGED <<liveDigest, ownerMessages, proseLeaked, seenKeys, duplicateDelivered, convBusy, droppedWhileBusy, seenDigest, failures>>

EmitProseOnly ==
  /\ wakeState = "running"
  /\ ownerMessages < MaxOwnerMsgs
  /\ wakeState' = "idle"
  /\ IF Mut = "proseLeaksToOwner"
     THEN /\ ownerMessages' = ownerMessages + 1
          /\ proseLeaked' = TRUE
     ELSE /\ UNCHANGED <<ownerMessages, proseLeaked>>
  /\ seenDigest' = wakeSnapshotDigest
  /\ UNCHANGED <<tick, liveDigest, lastCheckedDigest, wakeSnapshotDigest, wakeSawUnchanged, seenKeys, duplicateDelivered, convBusy, pendingDueCount, droppedWhileBusy, digestBeforeWake, failures>>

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
  /\ seenDigest' = wakeSnapshotDigest
  /\ UNCHANGED <<tick, liveDigest, lastCheckedDigest, wakeSnapshotDigest, wakeSawUnchanged, proseLeaked, convBusy, pendingDueCount, droppedWhileBusy, digestBeforeWake, failures>>

\* The model was down, or the wake died, before anybody looked at the state.
WakeFails ==
  /\ wakeState = "running"
  /\ failures < MaxFailures
  /\ failures' = failures + 1
  /\ wakeState' = "idle"
  /\ lastCheckedDigest' =
       IF Mut = "failedCountsAsSeen" THEN lastCheckedDigest ELSE digestBeforeWake
  /\ UNCHANGED <<tick, liveDigest, wakeSnapshotDigest, wakeSawUnchanged, ownerMessages, proseLeaked, seenKeys, duplicateDelivered, convBusy, pendingDueCount, droppedWhileBusy, digestBeforeWake, seenDigest>>

Next ==
  \/ \E d \in Digests : AdvanceLiveDigest(d)
  \/ StartConversationTurn
  \/ FinishConversationTurn
  \/ ScheduleDueWhileBusy
  \/ PreCheckAndWake
  \/ EmitProseOnly
  \/ WakeFails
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
  /\ convBusy \in BOOLEAN
  /\ pendingDueCount \in 0..MaxPending
  /\ droppedWhileBusy \in BOOLEAN
  /\ digestBeforeWake \in Digests
  /\ seenDigest \in Digests
  /\ failures \in 0..MaxFailures

NoUnchangedWake ==
  ~wakeSawUnchanged

NoProseLeakToOwner ==
  ~proseLeaked

NoDuplicateOwnerNotify ==
  ~duplicateDelivered

NoDroppedWhileBusy ==
  ~droppedWhileBusy

\* The pre-check may skip only a state that a wake really looked at.
SkippedStateWasSeen ==
  wakeState = "idle" => lastCheckedDigest = seenDigest

CoalescedPendingCatchup ==
  pendingDueCount <= 1
====
