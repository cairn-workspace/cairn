---------------- MODULE CoordinatorModelSwitch ----------------
EXTENDS Naturals, Sequences

CONSTANTS Mut

Models == {"A", "B", "C"}
MaxQueue == 2

VARIABLES
  pick,        \* model saved for the conversation
  live,        \* model the open session is set to
  sent,        \* model of the last message that started a turn
  inFlight,
  turnModel,   \* model the running turn uses
  queue        \* models of the messages waiting for the running turn

vars == <<pick, live, sent, inFlight, turnModel, queue>>

TypeOK ==
  /\ pick \in Models
  /\ live \in Models
  /\ sent \in Models
  /\ inFlight \in BOOLEAN
  /\ turnModel \in Models
  /\ queue \in Seq(Models)
  /\ Len(queue) <= MaxQueue

Init ==
  /\ pick = "A"
  /\ live = "A"
  /\ sent = "A"
  /\ inFlight = FALSE
  /\ turnModel = "A"
  /\ queue = <<>>

Pick(m) ==
  /\ pick' = m
  /\ live' = IF Mut = "applyOnPick" /\ ~inFlight THEN m ELSE live
  /\ UNCHANGED <<sent, inFlight, turnModel, queue>>

Start(m, keepsSession) ==
  /\ inFlight' = TRUE
  /\ sent' = m
  /\ live' = IF keepsSession THEN live ELSE m
  /\ turnModel' = live'

Send ==
  \/ /\ ~inFlight
     /\ queue = <<>>
     /\ Start(pick, FALSE)
     /\ UNCHANGED <<pick, queue>>
  \/ /\ inFlight
     /\ Len(queue) < MaxQueue
     /\ queue' = Append(queue, pick)
     /\ UNCHANGED <<pick, live, sent, inFlight, turnModel>>

EndTurn ==
  /\ inFlight
  /\ inFlight' = FALSE
  /\ UNCHANGED <<pick, live, sent, turnModel, queue>>

StartQueued ==
  /\ ~inFlight
  /\ queue # <<>>
  /\ Start(Head(queue), Mut = "queuedKeepsSession")
  /\ queue' = Tail(queue)
  /\ UNCHANGED pick

Next ==
  \/ \E m \in Models : Pick(m)
  \/ Send
  \/ EndTurn
  \/ StartQueued

Spec == Init /\ [][Next]_vars

PickAloneLeavesSessionAlone == live = sent

TurnRunsOnTheModelItWasSentWith == inFlight => turnModel = sent

=====================================================================
