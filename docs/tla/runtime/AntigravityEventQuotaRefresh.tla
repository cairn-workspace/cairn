---- MODULE AntigravityEventQuotaRefresh ----
\* Formal model of event-driven narrow /usage refresh for Antigravity accounts:
\*   apps/daemon/src/runtime/oar/runner-accounts/quota-event-refresh.ts
\*   apps/daemon/src/runtime/oar/runner-accounts/usage-record.ts
\*   apps/daemon/src/runtime/oar/runner-accounts.ts
\*
\* Scope: "a1" is the focus account carrying full lifecycle state; "a2" is a sibling
\* account occupying machine concurrency slots. Single-account invariants are checked
\* exhaustively on a1 across all interleavings with sibling a2 load and T3 timers.
\* attemptAge buckets time since lastAttemptAt for a1: 0=<60s, 1=>=60s<10m, 2=>=10m<30m, 3=>=30m.
\* MaxConcurrent is 1 here so machine-cap queueing and guard logic are exercised with
\* two accounts; the production constant (2) is asserted in daemon unit tests.
\*
\* Mut selects "none" (baseline) or one negative control per variant .cfg:
\*   "cooldownIgnoresFailure"             uses 10m cooldown after 2+ probe failures instead of 30m
\*   "probe429MarksLimited"               a probe-side 429 flips account routing state to limited
\*   "tickAutoPollsManualMode"            periodic time ticks auto-poll /usage in manual refresh mode
\*   "allowExceedMachineCap"              starts more than MaxConcurrent probes on one machine
\*   "dupSameAccount"                     starts a second concurrent probe for the same account
\*   "noticeAppendsDuplicate"             appends notice placeholder row alongside native buckets
\*   "nativeUpdateLeavesStalePlaceholder" leaves old placeholder row when native buckets arrive
\*   "fiveHourNoticeStampsWeekly"         a 5h-group exhaustion notice overwrites the weekly bucket percent
\*   "startIgnoresBackoff"                dequeued probe starts while probe-429 backoff is active
\*   "staleProbeClobbersObs"              in-flight probe completion overwrites a newer observation
\*   "tailRefreshDropped"                 completion drops trailing exhaust refresh instead of scheduling timer
\*   "probeWithoutToken"                 spawns agy /usage without a local token refresh_token

EXTENDS Naturals

CONSTANTS Mut

Accounts == {"a1", "a2"}
MaxObs == 2
MaxConcurrent == 1

VARIABLES
  inFlight,
  queued,
  accState,
  obsSeq,
  everAttempted,
  lastAttemptObsSeq,
  attemptAge,
  failCount,
  probeBackoff,
  unsupportedLatch,
  resetSettled,
  exhaustTimer,
  exhaustRetries,
  nativeWindowsPresent,
  placeholderRow,
  bucket5hPct,
  weeklyPct,
  badFailureCooldownProbe,
  badProbe429Limited,
  badTickPoll,
  badBackoffProbeStart,
  badWeeklyFrom5hNotice,
  badStaleClobber,
  badMissingTailExhaust,
  localToken,
  agyChild,
  badTokenlessUsageSpawn

vars == <<
  inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge,
  failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries,
  nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct,
  badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart,
  badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn
>>

ActiveTotal == inFlight["a1"] + inFlight["a2"]
HasMachineSlot == (Mut = "allowExceedMachineCap") \/ (ActiveTotal < MaxConcurrent)

TypeOK ==
  /\ inFlight \in [Accounts -> 0..2]
  /\ ActiveTotal <= 4
  /\ queued \in [Accounts -> BOOLEAN]
  /\ accState \in {"signed-in", "limited", "ineligible"}
  /\ obsSeq \in 0..MaxObs
  /\ everAttempted \in BOOLEAN
  /\ lastAttemptObsSeq \in 0..MaxObs
  /\ attemptAge \in 0..3
  /\ failCount \in 0..2
  /\ probeBackoff \in BOOLEAN
  /\ unsupportedLatch \in BOOLEAN
  /\ resetSettled \in BOOLEAN
  /\ exhaustTimer \in BOOLEAN
  /\ exhaustRetries \in 0..1
  /\ nativeWindowsPresent \in BOOLEAN
  /\ placeholderRow \in BOOLEAN
  /\ bucket5hPct \in {"p20", "p100"}
  /\ weeklyPct \in {"p20", "p100"}
  /\ badFailureCooldownProbe \in BOOLEAN
  /\ badProbe429Limited \in BOOLEAN
  /\ badTickPoll \in BOOLEAN
  /\ badBackoffProbeStart \in BOOLEAN
  /\ badWeeklyFrom5hNotice \in BOOLEAN
  /\ badStaleClobber \in BOOLEAN
  /\ badMissingTailExhaust \in BOOLEAN
  /\ localToken \in [Accounts -> BOOLEAN]
  /\ agyChild \in [Accounts -> 0..1]
  /\ badTokenlessUsageSpawn \in BOOLEAN

Init ==
  /\ inFlight = [a \in Accounts |-> 0]
  /\ queued = [a \in Accounts |-> FALSE]
  /\ accState = "signed-in"
  /\ obsSeq = 0
  /\ everAttempted = FALSE
  /\ lastAttemptObsSeq = 0
  /\ attemptAge = 3
  /\ failCount = 0
  /\ probeBackoff = FALSE
  /\ unsupportedLatch = FALSE
  /\ resetSettled = FALSE
  /\ exhaustTimer = FALSE
  /\ exhaustRetries = 0
  /\ nativeWindowsPresent = FALSE
  /\ placeholderRow = FALSE
  /\ bucket5hPct = "p20"
  /\ weeklyPct = "p20"
  /\ badFailureCooldownProbe = FALSE
  /\ badProbe429Limited = FALSE
  /\ badTickPoll = FALSE
  /\ badBackoffProbeStart = FALSE
  /\ badWeeklyFrom5hNotice = FALSE
  /\ badStaleClobber = FALSE
  /\ badMissingTailExhaust = FALSE
  /\ localToken = [a \in Accounts |-> TRUE]
  /\ agyChild = [a \in Accounts |-> 0]
  /\ badTokenlessUsageSpawn = FALSE

FocusBaseGateOk ==
  /\ accState \in {"signed-in", "limited"}
  /\ ~probeBackoff
  /\ ~unsupportedLatch

\* A read the owner asks for (opening the accounts, pressing refresh) waits for one minute after the
\* last one; a read on window focus waits for ten. Repeated failures make both wait longer.
OwnerAskedAge == 1
WindowFocusAge == 2

FocusCooldownOk(minAge) ==
  LET open == IF Mut /= "cooldownIgnoresFailure" /\ failCount >= 2
              THEN attemptAge >= 3
              ELSE attemptAge >= minAge
  IN open \/ resetSettled

FocusExhaustGateOk ==
  /\ attemptAge >= 1
  /\ (~everAttempted \/ obsSeq > lastAttemptObsSeq)

\* Complete assignment set for starting a probe on a1.
FocusStartAssigns ==
  /\ inFlight' = [inFlight EXCEPT !["a1"] = inFlight["a1"] + 1]
  /\ queued' = [queued EXCEPT !["a1"] = FALSE]
  /\ lastAttemptObsSeq' = obsSeq
  /\ everAttempted' = TRUE
  /\ attemptAge' = 0
  /\ resetSettled' = FALSE

FocusAsk(minAge) ==
  LET dedupOk == IF Mut = "dupSameAccount" THEN inFlight["a1"] < 2 ELSE inFlight["a1"] = 0 /\ ~queued["a1"]
      startsNow == HasMachineSlot \/ (Mut = "dupSameAccount" /\ inFlight["a1"] >= 1)
  IN
    /\ FocusBaseGateOk
    /\ FocusCooldownOk(minAge)
    /\ dedupOk
    /\ IF startsNow
       THEN FocusStartAssigns
       ELSE /\ queued' = [queued EXCEPT !["a1"] = TRUE]
            /\ UNCHANGED <<inFlight, lastAttemptObsSeq, everAttempted, attemptAge, resetSettled, localToken, agyChild, badTokenlessUsageSpawn>>
    /\ badFailureCooldownProbe' =
         (badFailureCooldownProbe \/
           (startsNow /\ failCount >= 2 /\ attemptAge < 3 /\ ~resetSettled))
    /\ UNCHANGED <<accState, obsSeq, failCount, probeBackoff, unsupportedLatch, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

FocusPanelOpen == FocusAsk(OwnerAskedAge)
FocusWindowFocus == FocusAsk(WindowFocusAge)

\* Sibling a2 activity (never blocked by a1's cooldown or probe backoff).
SiblingPanelOpen ==
  /\ inFlight["a2"] = 0 /\ ~queued["a2"]
  /\ IF HasMachineSlot
     THEN /\ inFlight' = [inFlight EXCEPT !["a2"] = 1]
          /\ UNCHANGED queued
     ELSE /\ queued' = [queued EXCEPT !["a2"] = TRUE]
          /\ UNCHANGED inFlight
  /\ UNCHANGED <<accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

StartQueuedA1 ==
  LET backoffOk == (Mut = "startIgnoresBackoff") \/ ~probeBackoff
  IN
    /\ queued["a1"]
    /\ inFlight["a1"] = 0
    /\ HasMachineSlot
    /\ backoffOk
    /\ FocusStartAssigns
    /\ badBackoffProbeStart' = (badBackoffProbeStart \/ probeBackoff)
    /\ UNCHANGED <<accState, obsSeq, failCount, probeBackoff, unsupportedLatch, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

StartQueuedSibling ==
  /\ queued["a2"]
  /\ inFlight["a2"] = 0
  /\ HasMachineSlot
  /\ queued' = [queued EXCEPT !["a2"] = FALSE]
  /\ inFlight' = [inFlight EXCEPT !["a2"] = 1]
  /\ UNCHANGED <<accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

\* T3 timer callback: always removes itself first, re-checks gate, retries at most once
\* only for cooldown decisions when rate-limit backoff is inactive.
FireFocusExhaustTimer ==
  /\ exhaustTimer
  /\ LET skipAll == ~FocusBaseGateOk \/ inFlight["a1"] > 0 \/ queued["a1"]
         gateProbe == ~skipAll /\ FocusExhaustGateOk
         retry == ~skipAll /\ ~FocusExhaustGateOk /\ exhaustRetries = 1 /\ ~probeBackoff
         startNow == gateProbe /\ HasMachineSlot
     IN /\ inFlight' = IF startNow THEN [inFlight EXCEPT !["a1"] = 1] ELSE inFlight
        /\ queued' = IF gateProbe /\ ~startNow THEN [queued EXCEPT !["a1"] = TRUE] ELSE queued
        /\ lastAttemptObsSeq' = IF startNow THEN obsSeq ELSE lastAttemptObsSeq
        /\ everAttempted' = IF startNow THEN TRUE ELSE everAttempted
        /\ attemptAge' = IF startNow THEN 0 ELSE attemptAge
        /\ resetSettled' = IF startNow THEN FALSE ELSE resetSettled
        /\ exhaustTimer' = retry
        /\ exhaustRetries' = 0
  /\ UNCHANGED <<accState, obsSeq, failCount, probeBackoff, unsupportedLatch, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

FocusProbeSuccess ==
  /\ agyChild' = [agyChild EXCEPT !["a1"] = 0]
  /\ inFlight["a1"] >= 1
  /\ LET hasNewerObs == (everAttempted /\ obsSeq > lastAttemptObsSeq)
         keepObs == hasNewerObs /\ Mut # "staleProbeClobbersObs"
         nextBucket == IF keepObs THEN bucket5hPct ELSE "p20"
         nextTimer == IF Mut = "tailRefreshDropped" THEN exhaustTimer ELSE (exhaustTimer \/ hasNewerObs)
     IN /\ inFlight' = [inFlight EXCEPT !["a1"] = inFlight["a1"] - 1]
        /\ bucket5hPct' = nextBucket
        /\ accState' = IF keepObs THEN accState ELSE (IF accState = "ineligible" THEN "ineligible" ELSE "signed-in")
        /\ exhaustTimer' = nextTimer
        /\ exhaustRetries' = IF hasNewerObs /\ Mut # "tailRefreshDropped" THEN 1 ELSE 0
        /\ nativeWindowsPresent' = TRUE
        /\ placeholderRow' = FALSE
        /\ badStaleClobber' = (badStaleClobber \/ (hasNewerObs /\ nextBucket # bucket5hPct))
        /\ badMissingTailExhaust' = (badMissingTailExhaust \/ (hasNewerObs /\ ~nextTimer))
        /\ probeBackoff' = FALSE
        /\ unsupportedLatch' = FALSE
        /\ failCount' = 0
  /\ UNCHANGED <<queued, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, resetSettled, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, localToken, badTokenlessUsageSpawn>>

SiblingProbeDone ==
  /\ agyChild' = [agyChild EXCEPT !["a2"] = 0]
  /\ inFlight["a2"] >= 1
  /\ inFlight' = [inFlight EXCEPT !["a2"] = inFlight["a2"] - 1]
  /\ UNCHANGED <<queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, badTokenlessUsageSpawn>>
FocusProbeRateLimited429 ==
  /\ agyChild' = [agyChild EXCEPT !["a1"] = 0]
  /\ inFlight["a1"] >= 1
  /\ LET nextState == IF Mut = "probe429MarksLimited" THEN "limited" ELSE accState
     IN /\ inFlight' = [inFlight EXCEPT !["a1"] = inFlight["a1"] - 1]
        /\ accState' = nextState
        /\ probeBackoff' = TRUE
        /\ badProbe429Limited' = (badProbe429Limited \/ (nextState # accState))
  /\ UNCHANGED <<queued, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, badTokenlessUsageSpawn>>

FocusProbeGenericFailure ==
  /\ agyChild' = [agyChild EXCEPT !["a1"] = 0]
  /\ inFlight["a1"] >= 1 /\ failCount < 2
  /\ inFlight' = [inFlight EXCEPT !["a1"] = inFlight["a1"] - 1]
  /\ failCount' = failCount + 1
  /\ UNCHANGED <<queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, badTokenlessUsageSpawn>>

FocusProbeUnsupported ==
  /\ agyChild' = [agyChild EXCEPT !["a1"] = 0]
  /\ inFlight["a1"] >= 1 /\ ~unsupportedLatch
  /\ inFlight' = [inFlight EXCEPT !["a1"] = inFlight["a1"] - 1]
  /\ unsupportedLatch' = TRUE
  /\ UNCHANGED <<queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, badTokenlessUsageSpawn>>

FocusObserveTurnExhaust ==
  /\ obsSeq < MaxObs
  /\ LET foldHere == nativeWindowsPresent
         nextPlaceholder == IF ~foldHere THEN TRUE ELSE (Mut = "noticeAppendsDuplicate")
         next5h == IF foldHere /\ Mut # "noticeAppendsDuplicate" THEN "p100" ELSE bucket5hPct
         nextWeekly == IF foldHere /\ Mut = "fiveHourNoticeStampsWeekly" THEN "p100" ELSE weeklyPct
     IN /\ obsSeq' = obsSeq + 1
        /\ accState' = "limited"
        /\ resetSettled' = FALSE
        /\ exhaustTimer' = TRUE
        /\ exhaustRetries' = IF exhaustTimer THEN exhaustRetries ELSE 1
        /\ placeholderRow' = nextPlaceholder
        /\ bucket5hPct' = next5h
        /\ weeklyPct' = nextWeekly
        /\ badWeeklyFrom5hNotice' = (badWeeklyFrom5hNotice \/ (nextWeekly # weeklyPct))
  /\ UNCHANGED <<inFlight, queued, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, nativeWindowsPresent, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

FocusObserveNativeUpdate ==
  /\ placeholderRow \/ ~nativeWindowsPresent
  /\ placeholderRow' = IF Mut = "nativeUpdateLeavesStalePlaceholder" THEN placeholderRow ELSE FALSE
  /\ nativeWindowsPresent' = TRUE
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

FocusWindowResetSettled ==
  /\ ~resetSettled
  /\ (bucket5hPct = "p100" \/ weeklyPct = "p100")
  /\ resetSettled' = TRUE
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

FocusAuthLost ==
  /\ accState # "ineligible"
  /\ accState' = "ineligible"
  /\ UNCHANGED <<inFlight, queued, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

ExternalUsageProbeRateLimit ==
  /\ ~probeBackoff
  /\ probeBackoff' = TRUE
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

PeriodicPollTick ==
  /\ Mut = "tickAutoPollsManualMode"
  /\ badTickPoll' = TRUE
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

TimeAdvance60s ==
  /\ attemptAge = 0
  /\ attemptAge' = 1
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

TimeAdvance10m ==
  /\ attemptAge = 1
  /\ attemptAge' = 2
  /\ probeBackoff' = FALSE
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, failCount, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

TimeAdvance30m ==
  /\ attemptAge = 2 \/ unsupportedLatch
  /\ attemptAge' = IF attemptAge = 2 THEN 3 ELSE attemptAge
  /\ unsupportedLatch' = FALSE
  /\ probeBackoff' = FALSE
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, failCount, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

\* accountUsage gate: spawns an agy /usage child only when the local token refresh_token exists.
SpawnUsageChild ==
  /\ \E a \in Accounts :
       /\ inFlight[a] >= 1
       /\ agyChild[a] = 0
       /\ localToken[a]
       /\ agyChild' = [agyChild EXCEPT ![a] = 1]
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, badTokenlessUsageSpawn>>

\* accountUsage token gate miss: returns reauth_required with zero agy child spawned.
FocusTokenGateReauth ==
  /\ inFlight["a1"] >= 1
  /\ ~localToken["a1"]
  /\ agyChild["a1"] = 0
  /\ inFlight' = [inFlight EXCEPT !["a1"] = inFlight["a1"] - 1]
  /\ failCount' = IF failCount < 2 THEN failCount + 1 ELSE 2
  /\ UNCHANGED <<queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken, agyChild, badTokenlessUsageSpawn>>

LoseLocalToken ==
  /\ \E a \in Accounts :
       /\ localToken[a]
       /\ localToken' = [localToken EXCEPT ![a] = FALSE]
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, agyChild, badTokenlessUsageSpawn>>

RestoreLocalToken ==
  /\ \E a \in Accounts :
       /\ ~localToken[a]
       /\ localToken' = [localToken EXCEPT ![a] = TRUE]
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, agyChild, badTokenlessUsageSpawn>>

\* Negative control: probeWithoutToken bypasses the local-token gate and spawns /usage anyway.
SpawnTokenlessUsageChild ==
  /\ Mut = "probeWithoutToken"
  /\ ~localToken["a1"]
  /\ agyChild["a1"] = 0
  /\ agyChild' = [agyChild EXCEPT !["a1"] = 1]
  /\ badTokenlessUsageSpawn' = TRUE
  /\ UNCHANGED <<inFlight, queued, accState, obsSeq, everAttempted, lastAttemptObsSeq, attemptAge, failCount, probeBackoff, unsupportedLatch, resetSettled, exhaustTimer, exhaustRetries, nativeWindowsPresent, placeholderRow, bucket5hPct, weeklyPct, badFailureCooldownProbe, badProbe429Limited, badTickPoll, badBackoffProbeStart, badWeeklyFrom5hNotice, badStaleClobber, badMissingTailExhaust, localToken>>

Next ==
  \/ FocusPanelOpen
  \/ FocusWindowFocus
  \/ SiblingPanelOpen
  \/ StartQueuedA1
  \/ StartQueuedSibling
  \/ SiblingProbeDone
  \/ FireFocusExhaustTimer
  \/ FocusProbeSuccess
  \/ FocusProbeRateLimited429
  \/ FocusProbeGenericFailure
  \/ FocusProbeUnsupported
  \/ FocusObserveTurnExhaust
  \/ FocusObserveNativeUpdate
  \/ FocusWindowResetSettled
  \/ FocusAuthLost
  \/ ExternalUsageProbeRateLimit
  \/ PeriodicPollTick
  \/ TimeAdvance60s
  \/ TimeAdvance10m
  \/ TimeAdvance30m
  \/ SpawnUsageChild
  \/ FocusTokenGateReauth
  \/ LoseLocalToken
  \/ RestoreLocalToken
  \/ SpawnTokenlessUsageChild

Spec == Init /\ [][Next]_vars

InvTypeOK == TypeOK
InvFailureCooldownRespected == ~badFailureCooldownProbe
InvProbe429RetainsCacheAndState == ~badProbe429Limited
InvTickNeverPollsManualQuota == ~badTickPoll
InvMachineConcurrencyBounded == ActiveTotal <= MaxConcurrent
InvPerAccountSingleFlight == inFlight["a1"] <= 1 /\ inFlight["a2"] <= 1
InvNoDuplicateGroupRows == ~(placeholderRow /\ nativeWindowsPresent)
InvFiveHourNoticeKeepsWeekly == ~badWeeklyFrom5hNotice
InvQueuedProbeRespectsBackoff == ~badBackoffProbeStart
InvStaleProbePreservesNewerObs == ~badStaleClobber
InvStaleProbeSchedulesTailRefresh == ~badMissingTailExhaust
InvNoUsageSpawnWithoutLocalToken == ~badTokenlessUsageSpawn
====
