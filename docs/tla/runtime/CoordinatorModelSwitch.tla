---------------- MODULE CoordinatorModelSwitch ----------------
EXTENDS Naturals

CONSTANTS Mut

Models == {"A", "B", "C"}

VARIABLES
  inFlight,
  switchActive,
  pendingSwitch,
  activeModel,
  dbModel,
  liveModel,
  lastRequestModel,
  sawConcurrent409

vars == <<
  inFlight,
  switchActive,
  pendingSwitch,
  activeModel,
  dbModel,
  liveModel,
  lastRequestModel,
  sawConcurrent409
>>

TypeOK ==
  /\ inFlight \in BOOLEAN
  /\ switchActive \in BOOLEAN
  /\ pendingSwitch \in Models \cup {"none"}
  /\ activeModel \in Models
  /\ dbModel \in Models
  /\ liveModel \in Models
  /\ lastRequestModel \in Models
  /\ sawConcurrent409 \in BOOLEAN

Init ==
  /\ inFlight = FALSE
  /\ switchActive = FALSE
  /\ pendingSwitch = "none"
  /\ activeModel = "A"
  /\ dbModel = "A"
  /\ liveModel = "A"
  /\ lastRequestModel = "A"
  /\ sawConcurrent409 = FALSE

StartTurn ==
  /\ ~inFlight
  /\ ~switchActive
  /\ inFlight' = TRUE
  /\ UNCHANGED <<switchActive, pendingSwitch, activeModel, dbModel, liveModel,
                 lastRequestModel, sawConcurrent409>>

EndTurn ==
  /\ inFlight
  /\ inFlight' = FALSE
  /\ UNCHANGED <<switchActive, pendingSwitch, activeModel, dbModel, liveModel,
                 lastRequestModel, sawConcurrent409>>

RequestSwitch(m) ==
  IF inFlight THEN
    \* Real model turn is running: reject with 409.
    \* Mutation "writeDbBeforeAdmit" writes DB before checking inFlight.
    /\ IF Mut = "writeDbBeforeAdmit"
       THEN dbModel' = m
       ELSE UNCHANGED dbModel
    /\ UNCHANGED <<inFlight, switchActive, pendingSwitch, activeModel,
                   liveModel, lastRequestModel, sawConcurrent409>>
  ELSE IF ~switchActive THEN
    /\ switchActive' = TRUE
    /\ activeModel' = m
    /\ pendingSwitch' = "none"
    /\ lastRequestModel' = m
    /\ UNCHANGED <<inFlight, dbModel, liveModel, sawConcurrent409>>
  ELSE
    \* Another switch is already running while idle.
    \* Mutation "rejectConcurrentSwitch409" rejects with 409 instead of coalescing.
    IF Mut = "rejectConcurrentSwitch409" THEN
      /\ sawConcurrent409' = TRUE
      /\ UNCHANGED <<inFlight, switchActive, pendingSwitch, activeModel,
                     dbModel, liveModel, lastRequestModel>>
    ELSE
      /\ pendingSwitch' = m
      /\ lastRequestModel' = m
      /\ UNCHANGED <<inFlight, switchActive, activeModel,
                     dbModel, liveModel, sawConcurrent409>>

FinishSwitch ==
  /\ switchActive
  /\ liveModel' = activeModel
  /\ dbModel' = activeModel
  /\ IF pendingSwitch # "none" THEN
       /\ activeModel' = pendingSwitch
       /\ pendingSwitch' = "none"
       /\ switchActive' = TRUE
     ELSE
       /\ switchActive' = FALSE
       /\ UNCHANGED <<activeModel, pendingSwitch>>
  /\ UNCHANGED <<inFlight, lastRequestModel, sawConcurrent409>>

Next ==
  \/ StartTurn
  \/ EndTurn
  \/ \E m \in Models : RequestSwitch(m)
  \/ FinishSwitch

Spec == Init /\ [][Next]_vars

DbMatchesLiveWhenIdle ==
  (~inFlight /\ ~switchActive /\ pendingSwitch = "none")
    => (dbModel = liveModel)

ConcurrentSwitchesNever409 ==
  ~sawConcurrent409

LastSwitchWinsWhenIdle ==
  (~inFlight /\ ~switchActive /\ pendingSwitch = "none")
    => (liveModel = lastRequestModel)

=====================================================================
