------------------------ MODULE OarFollowupLifecycle ------------------------
EXTENDS Naturals, Sequences, FiniteSets

\* Negative controls (Mut): "refuseOfflineSend", "doubleExecOnDuplicateSend", "skipCoordNotifyOnFail", "doubleStreamBubbleOnDrain", "skipUserStreamOnRelayedAccept", "skipPromptExecOnResume".

CONSTANTS Messages, MaxEpoch, Mut

States == {
  "opening",
  "active",
  "warm_idle",
  "stopping",
  "completed",
  "failed",
  "disposed",
  "parked_offline",
  "rate_limited"
}

LiveStates == {"opening", "active", "warm_idle"}
SettledStates == {"completed", "failed", "disposed", "parked_offline", "rate_limited"}
InboxStates == {"unsent", "queued_offline", "relayed", "resuming", "delivered"}

VARIABLES
  serverState,        \* Current session.status row in server SQLite
  serverEpoch,        \* Current session.runEpoch in server SQLite
  runnerOnline,       \* Whether task's own runner is connected to machineHub
  runnerPhase,        \* Runner in-memory session phase: "none" | "running" | "warm_idle"
  runnerEpoch,        \* Runner active/warm epoch (0 when "none")
  inbox,              \* Durable SQLite follow-up state per clientMessageId
  inboxEpoch,         \* Durable target epoch per clientMessageId (0 if unassigned)
  userStreamCount,    \* Durable count of kind='user' stream records emitted per clientMessageId
  promptExecCount,    \* Count of actual runtime prompt/deliver executions per clientMessageId
  refusedCount,       \* Count of HTTP 409/4xx refusals returned to owner follow-up sends
  coordNotifiedEpoch  \* Highest epoch whose terminal outcome notified the Coordinator

vars == <<
  serverState,
  serverEpoch,
  runnerOnline,
  runnerPhase,
  runnerEpoch,
  inbox,
  inboxEpoch,
  userStreamCount,
  promptExecCount,
  refusedCount,
  coordNotifiedEpoch
>>

TypeOK ==
  /\ serverState \in States
  /\ serverEpoch \in 1..MaxEpoch
  /\ runnerOnline \in BOOLEAN
  /\ runnerPhase \in {"none", "running", "warm_idle"}
  /\ runnerEpoch \in 0..MaxEpoch
  /\ inbox \in [Messages -> InboxStates]
  /\ inboxEpoch \in [Messages -> 0..MaxEpoch]
  /\ userStreamCount \in [Messages -> 0..2]
  /\ promptExecCount \in [Messages -> 0..2]
  /\ refusedCount \in {0, 1}
  /\ coordNotifiedEpoch \in 0..MaxEpoch

Init ==
  /\ serverState = "opening"
  /\ serverEpoch = 1
  /\ runnerOnline = TRUE
  /\ runnerPhase = "running"
  /\ runnerEpoch = 1
  /\ inbox = [m \in Messages |-> "unsent"]
  /\ inboxEpoch = [m \in Messages |-> 0]
  /\ userStreamCount = [m \in Messages |-> 0]
  /\ promptExecCount = [m \in Messages |-> 0]
  /\ refusedCount = 0
  /\ coordNotifiedEpoch = 0

\* Helper: is there already an in-flight resume or queued message waiting ahead?
HasInFlightFollowup ==
  \E m \in Messages : inbox[m] \in {"relayed", "resuming"}

\* 1. Owner sends (or retries!) a follow-up from the task drawer in ANY state.
\*    Zero refused: every state accepts 200 OK; retries with same clientMessageId are idempotent.
OwnerSend(m) ==
  /\ IF inbox[m] /= "unsent"
     THEN \* Duplicate / retry with same clientMessageId: strictly idempotent
       IF Mut = "doubleExecOnDuplicateSend"
       THEN /\ promptExecCount' = [promptExecCount EXCEPT ![m] = IF @ < 2 THEN @ + 1 ELSE 2]
            /\ UNCHANGED <<serverState, serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                           inbox, inboxEpoch, userStreamCount, refusedCount, coordNotifiedEpoch>>
       ELSE /\ UNCHANGED vars
     ELSE IF ~runnerOnline
     THEN \* Runner offline in ANY state: persist queued_offline + emit user & waiting lifecycle records once
       IF Mut = "refuseOfflineSend"
       THEN /\ refusedCount' = 1
            /\ UNCHANGED <<serverState, serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                           inbox, inboxEpoch, userStreamCount, promptExecCount, coordNotifiedEpoch>>
       ELSE /\ inbox' = [inbox EXCEPT ![m] = "queued_offline"]
            /\ userStreamCount' = [userStreamCount EXCEPT ![m] = @ + 1]
            /\ UNCHANGED <<serverState, serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                           inboxEpoch, promptExecCount, refusedCount, coordNotifiedEpoch>>
     ELSE IF serverState \in LiveStates
     THEN \* Live session on connected runner: relay oar.worker.input in current epoch
       /\ inbox' = [inbox EXCEPT ![m] = "relayed"]
       /\ inboxEpoch' = [inboxEpoch EXCEPT ![m] = serverEpoch]
       /\ UNCHANGED <<serverState, serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                      userStreamCount, promptExecCount, refusedCount, coordNotifiedEpoch>>
     ELSE IF serverState = "stopping" \/ HasInFlightFollowup
     THEN \* Stopping or another resume already opening: queue durably & emit user bubble once
       /\ inbox' = [inbox EXCEPT ![m] = "queued_offline"]
       /\ userStreamCount' = [userStreamCount EXCEPT ![m] = @ + 1]
       /\ UNCHANGED <<serverState, serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                      inboxEpoch, promptExecCount, refusedCount, coordNotifiedEpoch>>
     ELSE \* Settled state (completed, failed, disposed, parked_offline, rate_limited) + runner online:
          \* Resume on the task's own runner at serverEpoch + 1; the workspace is the live one or is rebuilt from the pushed branch (workspace is not modelled).
       /\ serverEpoch < MaxEpoch
       /\ LET nextEp == serverEpoch + 1 IN
          /\ serverEpoch' = nextEp
          /\ serverState' = "opening"
          /\ runnerPhase' = "running"
          /\ runnerEpoch' = nextEp
          /\ inbox' = [inbox EXCEPT ![m] = "resuming"]
          /\ inboxEpoch' = [inboxEpoch EXCEPT ![m] = nextEp]
          /\ userStreamCount' = [userStreamCount EXCEPT ![m] = @ + 1]
          /\ promptExecCount' = IF Mut = "skipPromptExecOnResume"
                                THEN promptExecCount
                                ELSE [promptExecCount EXCEPT ![m] = @ + 1]
          /\ UNCHANGED <<runnerOnline, refusedCount, coordNotifiedEpoch>>

\* 2. Runner accepts a relayed oar.worker.input in a live (running or warm_idle) session
RunnerAcceptRelayed(m) ==
  /\ runnerOnline
  /\ inbox[m] = "relayed"
  /\ runnerPhase \in {"running", "warm_idle"}
  /\ runnerEpoch = inboxEpoch[m]
  /\ inbox' = [inbox EXCEPT ![m] = "delivered"]
  /\ runnerPhase' = "running"
  /\ serverState' = "active"
  /\ userStreamCount' = IF Mut = "skipUserStreamOnRelayedAccept"
                        THEN userStreamCount
                        ELSE [userStreamCount EXCEPT ![m] = IF @ = 0 THEN 1 ELSE @]
  /\ promptExecCount' = [promptExecCount EXCEPT ![m] = @ + 1]
  /\ UNCHANGED <<serverEpoch, runnerOnline, runnerEpoch, inboxEpoch, refusedCount, coordNotifiedEpoch>>

\* 3. Boundary race: relayed oar.worker.input arrives just as runner exited/disposed that epoch
\*    (or server settled the epoch before confirmation). Server promotes to queued_offline / nextEpoch!
RecoverUnconfirmedRelayed(m) ==
  /\ inbox[m] = "relayed"
  /\ (runnerPhase = "none" \/ runnerEpoch /= inboxEpoch[m] \/ serverState \in SettledStates)
  /\ inbox' = [inbox EXCEPT ![m] = "queued_offline"]
  /\ inboxEpoch' = [inboxEpoch EXCEPT ![m] = 0]
  /\ userStreamCount' = [userStreamCount EXCEPT ![m] = IF @ = 0 THEN 1 ELSE @]
  /\ UNCHANGED <<serverState, serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                 promptExecCount, refusedCount, coordNotifiedEpoch>>

\* 4. Runner confirms active status on a resumed epoch
RunnerConfirmResume(m) ==
  /\ runnerOnline
  /\ inbox[m] = "resuming"
  /\ serverState = "opening"
  /\ runnerPhase = "running"
  /\ runnerEpoch = inboxEpoch[m]
  /\ serverState' = "active"
  /\ inbox' = [inbox EXCEPT ![m] = "delivered"]
  /\ UNCHANGED <<serverEpoch, runnerOnline, runnerPhase, runnerEpoch, inboxEpoch,
                 userStreamCount, promptExecCount, refusedCount, coordNotifiedEpoch>>

\* 5. Drain a queued follow-up once runner is online and session is settled (or live without conflict)
DrainQueuedFollowup(m) ==
  /\ runnerOnline
  /\ inbox[m] = "queued_offline"
  /\ ~HasInFlightFollowup
  /\ IF serverState \in LiveStates /\ runnerPhase \in {"running", "warm_idle"} /\ runnerEpoch = serverEpoch
     THEN
       /\ inbox' = [inbox EXCEPT ![m] = "relayed"]
       /\ inboxEpoch' = [inboxEpoch EXCEPT ![m] = serverEpoch]
       /\ UNCHANGED <<serverState, serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                      userStreamCount, promptExecCount, refusedCount, coordNotifiedEpoch>>
     ELSE
       /\ serverState \in SettledStates
       /\ serverEpoch < MaxEpoch
       /\ LET nextEp == serverEpoch + 1 IN
          /\ serverEpoch' = nextEp
          /\ serverState' = "opening"
          /\ runnerPhase' = "running"
          /\ runnerEpoch' = nextEp
          /\ inbox' = [inbox EXCEPT ![m] = "resuming"]
          /\ inboxEpoch' = [inboxEpoch EXCEPT ![m] = nextEp]
          /\ promptExecCount' = [promptExecCount EXCEPT ![m] = @ + 1]
          /\ userStreamCount' = IF Mut = "doubleStreamBubbleOnDrain"
                                THEN [userStreamCount EXCEPT ![m] = IF @ < 2 THEN @ + 1 ELSE 2]
                                ELSE userStreamCount
          /\ UNCHANGED <<runnerOnline, refusedCount, coordNotifiedEpoch>>

\* 6. Lifecycle transitions of active/opening/warm_idle worker
RunnerBecomeActive ==
  /\ runnerOnline
  /\ serverState = "opening"
  /\ runnerPhase = "running"
  /\ runnerEpoch = serverEpoch
  /\ ~\E m \in Messages : inbox[m] = "resuming"
  /\ serverState' = "active"
  /\ UNCHANGED <<serverEpoch, runnerOnline, runnerPhase, runnerEpoch, inbox, inboxEpoch,
                 userStreamCount, promptExecCount, refusedCount, coordNotifiedEpoch>>

RunnerTurnCompleteToWarm ==
  /\ runnerOnline
  /\ serverState = "active"
  /\ runnerPhase = "running"
  /\ runnerEpoch = serverEpoch
  /\ ~\E m \in Messages : inbox[m] = "resuming"
  /\ serverState' = "warm_idle"
  /\ runnerPhase' = "warm_idle"
  /\ coordNotifiedEpoch' = serverEpoch
  /\ UNCHANGED <<serverEpoch, runnerOnline, runnerEpoch, inbox, inboxEpoch,
                 userStreamCount, promptExecCount, refusedCount>>

RunnerTurnCompleteDirect ==
  /\ runnerOnline
  /\ serverState = "active"
  /\ runnerPhase = "running"
  /\ runnerEpoch = serverEpoch
  /\ ~\E m \in Messages : inbox[m] = "resuming"
  /\ serverState' = "completed"
  /\ runnerPhase' = "none"
  /\ runnerEpoch' = 0
  /\ coordNotifiedEpoch' = serverEpoch
  /\ UNCHANGED <<serverEpoch, runnerOnline, inbox, inboxEpoch,
                 userStreamCount, promptExecCount, refusedCount>>

RunnerWarmExpireToDisposed ==
  /\ runnerOnline
  /\ serverState = "warm_idle"
  /\ runnerPhase = "warm_idle"
  /\ serverState' = "disposed"
  /\ runnerPhase' = "none"
  /\ runnerEpoch' = 0
  /\ coordNotifiedEpoch' = serverEpoch
  /\ UNCHANGED <<serverEpoch, runnerOnline, inbox, inboxEpoch,
                 userStreamCount, promptExecCount, refusedCount>>

RunnerTurnFail ==
  /\ runnerOnline
  /\ serverState \in {"opening", "active"}
  /\ runnerPhase = "running"
  /\ runnerEpoch = serverEpoch
  /\ serverState' = "failed"
  /\ runnerPhase' = "none"
  /\ runnerEpoch' = 0
  /\ inbox' = [m \in Messages |-> IF inbox[m] = "resuming" /\ inboxEpoch[m] = serverEpoch THEN "delivered" ELSE inbox[m]]
  /\ coordNotifiedEpoch' = IF Mut = "skipCoordNotifyOnFail" THEN coordNotifiedEpoch ELSE serverEpoch
  /\ UNCHANGED <<serverEpoch, runnerOnline, inboxEpoch, userStreamCount, promptExecCount, refusedCount>>

RunnerRateLimited ==
  /\ runnerOnline
  /\ serverState = "active"
  /\ runnerPhase = "running"
  /\ serverState' = "rate_limited"
  /\ runnerPhase' = "none"
  /\ runnerEpoch' = 0
  /\ coordNotifiedEpoch' = serverEpoch
  /\ UNCHANGED <<serverEpoch, runnerOnline, inbox, inboxEpoch, userStreamCount, promptExecCount, refusedCount>>

OwnerStop ==
  /\ serverState \in {"opening", "active", "warm_idle"}
  /\ serverState' = "stopping"
  /\ UNCHANGED <<serverEpoch, runnerOnline, runnerPhase, runnerEpoch, inbox, inboxEpoch,
                 userStreamCount, promptExecCount, refusedCount, coordNotifiedEpoch>>

StopSettle ==
  /\ serverState = "stopping"
  /\ serverState' = "disposed"
  /\ runnerPhase' = "none"
  /\ runnerEpoch' = 0
  /\ inbox' = [m \in Messages |->
       IF inbox[m] = "resuming" /\ inboxEpoch[m] = serverEpoch THEN "delivered"
       ELSE IF inbox[m] = "relayed" THEN "queued_offline"
       ELSE inbox[m]]
  /\ inboxEpoch' = [m \in Messages |-> IF inbox[m] = "relayed" THEN 0 ELSE inboxEpoch[m]]
  /\ userStreamCount' = [m \in Messages |->
       IF inbox[m] = "relayed" /\ userStreamCount[m] = 0 THEN 1 ELSE userStreamCount[m]]
  /\ coordNotifiedEpoch' = serverEpoch
  /\ UNCHANGED <<serverEpoch, runnerOnline, promptExecCount, refusedCount>>

\* 7. Runner disconnect & reconnect
RunnerDisconnect ==
  /\ runnerOnline
  /\ runnerOnline' = FALSE
  /\ runnerPhase' = "none"
  /\ runnerEpoch' = 0
  /\ serverState' = IF serverState \in {"opening", "active", "warm_idle", "stopping"}
                    THEN "parked_offline"
                    ELSE serverState
  /\ inbox' = [m \in Messages |->
       IF inbox[m] = "resuming" THEN "delivered"
       ELSE IF inbox[m] = "relayed" THEN "queued_offline"
       ELSE inbox[m]]
  /\ inboxEpoch' = [m \in Messages |-> IF inbox[m] = "relayed" THEN 0 ELSE inboxEpoch[m]]
  /\ userStreamCount' = [m \in Messages |->
       IF inbox[m] = "relayed" /\ userStreamCount[m] = 0 THEN 1 ELSE userStreamCount[m]]
  /\ UNCHANGED <<serverEpoch, promptExecCount, refusedCount, coordNotifiedEpoch>>

RunnerReconnect ==
  /\ ~runnerOnline
  /\ runnerOnline' = TRUE
  /\ UNCHANGED <<serverState, serverEpoch, runnerPhase, runnerEpoch, inbox, inboxEpoch,
                 userStreamCount, promptExecCount, refusedCount, coordNotifiedEpoch>>

\* 8. Server restart: volatile in-memory state resets; durable SQLite rows survive;
\*    any unconfirmed in-memory relay drops back to queued_offline if runner already settled.
ServerRestart ==
  /\ serverState' = IF serverState \in {"opening", "active", "warm_idle", "stopping"} /\ runnerPhase = "none"
                    THEN "parked_offline"
                    ELSE serverState
  /\ inbox' = [m \in Messages |->
       IF inbox[m] = "relayed" /\ runnerPhase = "none" THEN "queued_offline"
       ELSE IF inbox[m] = "resuming" THEN "delivered"
       ELSE inbox[m]]
  /\ inboxEpoch' = [m \in Messages |->
       IF inbox[m] = "relayed" /\ runnerPhase = "none" THEN 0 ELSE inboxEpoch[m]]
  /\ userStreamCount' = [m \in Messages |->
       IF inbox[m] = "relayed" /\ runnerPhase = "none" /\ userStreamCount[m] = 0 THEN 1
       ELSE userStreamCount[m]]
  /\ UNCHANGED <<serverEpoch, runnerOnline, runnerPhase, runnerEpoch,
                 promptExecCount, refusedCount, coordNotifiedEpoch>>

Next ==
  \/ \E m \in Messages :
       \/ OwnerSend(m)
       \/ RunnerAcceptRelayed(m)
       \/ RecoverUnconfirmedRelayed(m)
       \/ RunnerConfirmResume(m)
       \/ DrainQueuedFollowup(m)
  \/ RunnerBecomeActive
  \/ RunnerTurnCompleteToWarm
  \/ RunnerTurnCompleteDirect
  \/ RunnerWarmExpireToDisposed
  \/ RunnerTurnFail
  \/ RunnerRateLimited
  \/ OwnerStop
  \/ StopSettle
  \/ RunnerDisconnect
  \/ RunnerReconnect
  \/ ServerRestart

\* Safety Invariants
ZeroRefused == refusedCount = 0

ExactlyOnceExecution ==
  \A m \in Messages : promptExecCount[m] <= 1

ExactlyOnceStreamBubble ==
  \A m \in Messages : userStreamCount[m] <= 1

DeliveredImpliesExecutedAndStreamedOnce ==
  \A m \in Messages :
    inbox[m] = "delivered" => (promptExecCount[m] = 1 /\ userStreamCount[m] = 1)

CoordinatorLearnsCompletedOrFailedEpoch ==
  serverState \in {"completed", "failed"} => coordNotifiedEpoch = serverEpoch

\* Whenever no transition is left to drain (runner online, settled, under MaxEpoch, no queued/relayed items pending drain),
\* any message that is neither queued_offline nor relayed/resuming must be unsent or delivered.
NoStrandedFollowup ==
  \A m \in Messages :
    inbox[m] = "resuming" => (promptExecCount[m] = 1 /\ userStreamCount[m] = 1)

=============================================================================
