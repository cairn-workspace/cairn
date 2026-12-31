---- MODULE CoordinatorRuntimeContextDelta ----
EXTENDS Naturals

CONSTANT Mut

Accounts == {"a1", "a2"}
Models == {"m1", "m2"}
MaxEpoch == 3

VARIABLES
  activeAccount,
  activeModel,
  epoch,
  deliveredEpoch,
  sessionAccount,
  sessionModel,
  pendingDelta,
  deltaAccount,
  deltaModel,
  deltaEpoch,
  inTurn,
  turnEpoch,
  turnAccount,
  retryCarry

vars == <<
  activeAccount,
  activeModel,
  epoch,
  deliveredEpoch,
  sessionAccount,
  sessionModel,
  pendingDelta,
  deltaAccount,
  deltaModel,
  deltaEpoch,
  inTurn,
  turnEpoch,
  turnAccount,
  retryCarry
>>

Init ==
  /\ activeAccount = "a1"
  /\ activeModel = "m1"
  /\ epoch = 1
  /\ deliveredEpoch = 1
  /\ sessionAccount = "a1"
  /\ sessionModel = "m1"
  /\ pendingDelta = "none"
  /\ deltaAccount = "none"
  /\ deltaModel = "none"
  /\ deltaEpoch = 0
  /\ inTurn = FALSE
  /\ turnEpoch = 0
  /\ turnAccount = "none"
  /\ retryCarry = FALSE

SwitchAccount(a) ==
  /\ a \in Accounts
  /\ a # activeAccount
  /\ epoch < MaxEpoch
  /\ ~inTurn
  /\ activeAccount' = a
  /\ epoch' = epoch + 1
  /\ IF Mut = "skipDeltaOnSwitch"
     THEN UNCHANGED <<pendingDelta, deltaAccount, deltaModel, deltaEpoch>>
     ELSE /\ pendingDelta' = "queued"
          /\ deltaAccount' = a
          /\ deltaModel' = activeModel
          /\ deltaEpoch' = epoch + 1
  /\ deliveredEpoch' = IF Mut = "advanceDeliveredOnSwitch" THEN epoch + 1 ELSE deliveredEpoch
  /\ UNCHANGED <<activeModel, sessionAccount, sessionModel, inTurn, turnEpoch, turnAccount, retryCarry>>

SwitchModel(m) ==
  /\ m \in Models
  /\ m # activeModel
  /\ epoch < MaxEpoch
  /\ ~inTurn
  /\ activeModel' = m
  /\ epoch' = epoch + 1
  /\ IF Mut = "skipDeltaOnSwitch"
     THEN UNCHANGED <<pendingDelta, deltaAccount, deltaModel, deltaEpoch>>
     ELSE /\ pendingDelta' = "queued"
          /\ deltaAccount' = activeAccount
          /\ deltaModel' = m
          /\ deltaEpoch' = epoch + 1
  /\ UNCHANGED <<activeAccount, deliveredEpoch, sessionAccount, sessionModel, inTurn, turnEpoch, turnAccount, retryCarry>>

StartTurn ==
  /\ ~inTurn
  /\ ~retryCarry
  /\ inTurn' = TRUE
  /\ turnEpoch' = epoch
  /\ IF pendingDelta = "queued"
     THEN /\ sessionAccount' = deltaAccount
          /\ sessionModel' = deltaModel
          /\ deliveredEpoch' = deltaEpoch
          /\ turnAccount' = deltaAccount
          /\ pendingDelta' = "none"
          /\ deltaAccount' = "none"
          /\ deltaModel' = "none"
          /\ deltaEpoch' = 0
     ELSE /\ turnAccount' = sessionAccount
          /\ UNCHANGED <<sessionAccount, sessionModel, deliveredEpoch, pendingDelta, deltaAccount, deltaModel, deltaEpoch>>
  /\ UNCHANGED <<activeAccount, activeModel, epoch, retryCarry>>

CompleteTurn ==
  /\ inTurn
  /\ inTurn' = FALSE
  /\ turnEpoch' = 0
  /\ turnAccount' = "none"
  /\ retryCarry' = FALSE
  /\ UNCHANGED <<activeAccount, activeModel, epoch, deliveredEpoch, sessionAccount, sessionModel, pendingDelta, deltaAccount, deltaModel, deltaEpoch>>

FailTurnForRetry ==
  /\ inTurn
  /\ inTurn' = FALSE
  /\ retryCarry' = TRUE
  /\ UNCHANGED <<activeAccount, activeModel, epoch, deliveredEpoch, sessionAccount, sessionModel, pendingDelta, deltaAccount, deltaModel, deltaEpoch, turnEpoch, turnAccount>>

RetryTurn ==
  /\ ~inTurn
  /\ retryCarry
  /\ inTurn' = TRUE
  /\ retryCarry' = FALSE
  /\ turnEpoch' = epoch
  /\ IF Mut = "retryReusesStaleAccount"
     THEN /\ UNCHANGED <<sessionAccount, sessionModel, deliveredEpoch, pendingDelta, deltaAccount, deltaModel, deltaEpoch, turnAccount>>
     ELSE /\ sessionAccount' = activeAccount
          /\ sessionModel' = activeModel
          /\ deliveredEpoch' = epoch
          /\ turnAccount' = activeAccount
          /\ pendingDelta' = "none"
          /\ deltaAccount' = "none"
          /\ deltaModel' = "none"
          /\ deltaEpoch' = 0
  /\ UNCHANGED <<activeAccount, activeModel, epoch>>

HandoffSession ==
  /\ ~inTurn
  /\ epoch < MaxEpoch
  /\ epoch' = epoch + 1
  /\ IF Mut = "handoffKeepsOldAccount"
     THEN /\ UNCHANGED <<sessionAccount, sessionModel, deliveredEpoch, pendingDelta, deltaAccount, deltaModel, deltaEpoch>>
     ELSE /\ sessionAccount' = "none"
          /\ sessionModel' = "none"
          /\ deliveredEpoch' = 0
          /\ pendingDelta' = "queued"
          /\ deltaAccount' = activeAccount
          /\ deltaModel' = activeModel
          /\ deltaEpoch' = epoch + 1
  /\ UNCHANGED <<activeAccount, activeModel, inTurn, turnEpoch, turnAccount, retryCarry>>

Next ==
  \/ \E a \in Accounts : SwitchAccount(a)
  \/ \E m \in Models : SwitchModel(m)
  \/ StartTurn
  \/ CompleteTurn
  \/ FailTurnForRetry
  \/ RetryTurn
  \/ HandoffSession

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ activeAccount \in Accounts
  /\ activeModel \in Models
  /\ epoch \in 1..MaxEpoch
  /\ deliveredEpoch \in 0..MaxEpoch
  /\ sessionAccount \in Accounts \cup {"none"}
  /\ sessionModel \in Models \cup {"none"}
  /\ pendingDelta \in {"none", "queued"}
  /\ deltaAccount \in Accounts \cup {"none"}
  /\ deltaModel \in Models \cup {"none"}
  /\ deltaEpoch \in 0..MaxEpoch
  /\ inTurn \in BOOLEAN
  /\ turnEpoch \in 0..MaxEpoch
  /\ turnAccount \in Accounts \cup {"none"}
  /\ retryCarry \in BOOLEAN

ExecutingTurnMatchesActiveAccount ==
  (inTurn /\ turnEpoch = epoch) => turnAccount = activeAccount

FreshDeltaBeforeTurn ==
  (inTurn /\ turnEpoch = epoch) =>
    (sessionAccount = activeAccount /\ sessionModel = activeModel)

NoStaleDeltaQueued ==
  pendingDelta = "queued" =>
    (deltaEpoch = epoch /\ deltaAccount = activeAccount /\ deltaModel = activeModel)

DeliveredEpochConsistent ==
  deliveredEpoch = epoch =>
    (sessionAccount = activeAccount /\ sessionModel = activeModel)
====
