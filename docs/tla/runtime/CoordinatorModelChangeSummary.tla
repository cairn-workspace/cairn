---------------- MODULE CoordinatorModelChangeSummary ----------------
EXTENDS Naturals

CONSTANTS Mut

MaxMsgs == 5
Room == 2     \* newest messages a handoff carries word for word
None == 99

VARIABLES
  msgs,     \* messages in the conversation
  session,  \* model whose session is open
  picked,   \* model the next message goes to
  draft,    \* messages covered by the summary held for the change, None without one
  writing,  \* messages the summary being written covers, None when nothing is written
  marker,   \* messages covered by the recorded summary
  gap,      \* a handoff left out messages although a summary was ready
  early     \* the conversation was changed by a pick alone

vars == <<msgs, session, picked, draft, writing, marker, gap, early>>

TypeOK ==
  /\ msgs \in 0..MaxMsgs
  /\ session \in {"old", "new"}
  /\ picked \in {"old", "new"}
  /\ draft \in 0..MaxMsgs \cup {None}
  /\ writing \in 0..MaxMsgs \cup {None}
  /\ marker \in 0..MaxMsgs
  /\ gap \in BOOLEAN
  /\ early \in BOOLEAN

Init ==
  /\ msgs = 0 /\ session = "old" /\ picked = "old"
  /\ draft = None /\ writing = None /\ marker = 0
  /\ gap = FALSE /\ early = FALSE

Pick(m) ==
  /\ m # picked
  /\ picked' = m
  /\ IF m = session /\ Mut # "keepDraftOnRevert"
     THEN draft' = None /\ writing' = None
     ELSE UNCHANGED <<draft, writing>>
  /\ UNCHANGED <<msgs, session, marker, gap, early>>

StartWriting ==
  /\ picked # session /\ writing = None /\ draft = None
  /\ msgs > marker + Room
  /\ writing' = msgs
  /\ UNCHANGED <<msgs, session, picked, draft, marker, gap, early>>

FinishWriting ==
  /\ writing # None
  /\ writing' = None
  /\ draft' = writing
  /\ IF Mut = "recordWhenWritten"
     THEN marker' = writing /\ early' = TRUE
     ELSE UNCHANGED <<marker, early>>
  /\ UNCHANGED <<msgs, session, picked, gap>>

\* A background message (a finished task) can arrive while the summary waits.
Arrive ==
  /\ msgs < MaxMsgs
  /\ msgs' = msgs + 1
  /\ UNCHANGED <<session, picked, draft, writing, marker, gap, early>>

Covered ==
  IF draft = None THEN marker
  ELSE IF Mut = "coverUpToSend" THEN msgs ELSE draft

Send ==
  /\ msgs < MaxMsgs
  /\ msgs' = msgs + 1
  /\ IF picked # session
     THEN /\ marker' = Covered
          /\ gap' = (gap \/ (draft # None /\ Covered > draft))
     ELSE UNCHANGED <<marker, gap>>
  /\ session' = picked
  /\ draft' = None /\ writing' = None
  /\ UNCHANGED <<picked, early>>

Next == (\E m \in {"old", "new"} : Pick(m)) \/ StartWriting \/ FinishWriting \/ Arrive \/ Send

Spec == Init /\ [][Next]_vars

PickAloneChangesNothing == ~early
SummaryClaimsOnlyWhatItRead == ~gap
NothingWrittenWithoutAChange == picked = session => (writing = None /\ draft = None)

=====================================================================
