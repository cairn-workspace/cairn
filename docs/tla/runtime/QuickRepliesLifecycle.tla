---- MODULE QuickRepliesLifecycle ----
\* Suggested quick-replies lifecycle across silent system rows, active-run
\* settling, and steered-turn timestamp ordering:
\* - Silent system rows (thread-report, compaction, thread-message,
\*   oar_quota_wait) arriving after quick replies never hide live chips.
\* - While the owning step is still running/settling, passing runningStepId
\*   keeps that step's quick replies visible instead of hiding them.
\* - On steered turns where replyCreatedAt is bumped past wall clock,
\*   storeQuickReplies enforces minCreatedAt >= replyCreatedAt so quick
\*   replies never sort before the reply or bumped user row.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "threadReportHides"      silent system row hides live quick replies
\*   "missingRunningStepId"   liveQuickReplies omits runningStepId while settling
\*   "staleTimestampOnSteer"    storeQuickReplies uses bare clock < replyCreatedAt
\*   "staleRunSettledClearsNewer" stale runSettled clears a newer running step

EXTENDS Naturals

CONSTANT Mut, MaxStep, MaxClock

VARIABLES
  clock, step, running, runningStep, replyStored, replyTs,
  qrStored, qrStep, qrTs, silentRowAfterQr,
  visibleAfterSilent, visibleWhileSettling, staleRunSettledBroken

vars == <<
  clock, step, running, runningStep, replyStored, replyTs,
  qrStored, qrStep, qrTs, silentRowAfterQr,
  visibleAfterSilent, visibleWhileSettling, staleRunSettledBroken
>>

ComputeVisible(isRunning, rStep, hasQr, qStep, silentAfter) ==
  IF ~hasQr THEN FALSE
  ELSE IF isRunning /\ (IF Mut = "missingRunningStepId" THEN 0 ELSE rStep) /= qStep THEN FALSE
  ELSE IF silentAfter /\ Mut = "threadReportHides" THEN FALSE
  ELSE TRUE

Init ==
  /\ clock = 1
  /\ step = 1
  /\ running = TRUE
  /\ runningStep = 1
  /\ replyStored = FALSE
  /\ replyTs = 0
  /\ qrStored = FALSE
  /\ qrStep = 0
  /\ qrTs = 0
  /\ silentRowAfterQr = FALSE
  /\ visibleAfterSilent = TRUE
  /\ visibleWhileSettling = TRUE
  /\ staleRunSettledBroken = FALSE

SteerBumpsReplyAndStoresQr ==
  /\ running
  /\ ~replyStored
  /\ clock < MaxClock
  /\ LET bumpedReplyTs == clock + 1
         storedQrTs == IF Mut = "staleTimestampOnSteer" THEN clock ELSE bumpedReplyTs
     IN /\ replyStored' = TRUE
        /\ replyTs' = bumpedReplyTs
        /\ qrStored' = TRUE
        /\ qrStep' = step
        /\ qrTs' = storedQrTs
        /\ visibleWhileSettling' = ComputeVisible(TRUE, runningStep, TRUE, step, silentRowAfterQr)
        /\ UNCHANGED <<clock, step, running, runningStep, silentRowAfterQr, visibleAfterSilent, staleRunSettledBroken>>

SilentSystemRowArrives ==
  /\ qrStored
  /\ ~silentRowAfterQr
  /\ silentRowAfterQr' = TRUE
  /\ visibleAfterSilent' = ComputeVisible(FALSE, 0, qrStored, qrStep, TRUE)
  /\ UNCHANGED <<clock, step, running, runningStep, replyStored, replyTs, qrStored, qrStep, qrTs, visibleWhileSettling, staleRunSettledBroken>>

SettleRun ==
  /\ running
  /\ replyStored
  /\ running' = FALSE
  /\ runningStep' = 0
  /\ UNCHANGED <<clock, step, replyStored, replyTs, qrStored, qrStep, qrTs, silentRowAfterQr, visibleAfterSilent, visibleWhileSettling, staleRunSettledBroken>>

ReceiveStaleRunSettled ==
  /\ running
  /\ step > 1
  /\ ~staleRunSettledBroken
  /\ IF Mut = "staleRunSettledClearsNewer"
       THEN /\ running' = FALSE
            /\ runningStep' = 0
            /\ staleRunSettledBroken' = TRUE
       ELSE /\ running' = running
            /\ runningStep' = runningStep
            /\ staleRunSettledBroken' = FALSE
  /\ UNCHANGED <<clock, step, replyStored, replyTs, qrStored, qrStep, qrTs, silentRowAfterQr, visibleAfterSilent, visibleWhileSettling>>

StartNextStep ==
  /\ ~running
  /\ step < MaxStep
  /\ clock < MaxClock
  /\ step' = step + 1
  /\ clock' = clock + 1
  /\ running' = TRUE
  /\ runningStep' = step + 1
  /\ replyStored' = FALSE
  /\ replyTs' = 0
  /\ qrStored' = FALSE
  /\ qrStep' = 0
  /\ qrTs' = 0
  /\ silentRowAfterQr' = FALSE
  /\ visibleAfterSilent' = TRUE
  /\ visibleWhileSettling' = TRUE
  /\ UNCHANGED <<staleRunSettledBroken>>

Next ==
  \/ SteerBumpsReplyAndStoresQr
  \/ SilentSystemRowArrives
  \/ SettleRun
  \/ ReceiveStaleRunSettled
  \/ StartNextStep

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ clock \in 1..MaxClock
  /\ step \in 1..MaxStep
  /\ running \in BOOLEAN
  /\ runningStep \in 0..MaxStep
  /\ replyStored \in BOOLEAN
  /\ replyTs \in 0..(MaxClock + 1)
  /\ qrStored \in BOOLEAN
  /\ qrStep \in 0..MaxStep
  /\ qrTs \in 0..(MaxClock + 1)
  /\ silentRowAfterQr \in BOOLEAN
  /\ visibleAfterSilent \in BOOLEAN
  /\ visibleWhileSettling \in BOOLEAN
  /\ staleRunSettledBroken \in BOOLEAN

LiveVisibleAfterSilentSystem ==
  (qrStored /\ silentRowAfterQr) => visibleAfterSilent

LiveVisibleDuringOwnStepSettling ==
  (qrStored /\ running /\ runningStep = qrStep) => visibleWhileSettling

QuickRepliesOrderedAfterReply ==
  (replyStored /\ qrStored) => qrTs >= replyTs

ActiveRunSurvivesStaleRunSettled ==
  ~staleRunSettledBroken
====
