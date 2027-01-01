---- MODULE ImSendRetryLease ----
EXTENDS Naturals

\* One chat message in the external effect outbox. A try is claimed as "sending"; after a failed
\* try the row goes back to "pending" for the wait. A server that dies with a try in flight cannot
\* know whether the chat got it, so that row becomes "interrupted": it is never sent again, and the
\* chat is told once that a message may be missing.
\*
\* Mut selects "none" or a negative control:
\*   - "waitWhileSending": the row stays "sending" during the wait; breaks OnlyRealDoubtInterrupts
\*   - "silentInterrupt": nobody is told; breaks LostMessageIsTold
\*   - "resendInterrupted": the row is sent again; breaks AtMostOneCopy

CONSTANTS Mut, MaxTries

VARIABLES row, wire, waiting, copies, doubt, notices, tries
vars == <<row, wire, waiting, copies, doubt, notices, tries>>

TypeOK ==
  /\ row \in {"pending", "sending", "delivered", "interrupted"}
  /\ wire \in {"none", "flying", "arrived"}
  /\ waiting \in BOOLEAN
  /\ copies \in 0..MaxTries
  /\ doubt \in BOOLEAN
  /\ notices \in 0..1
  /\ tries \in 0..MaxTries

Init ==
  /\ row = "pending" /\ wire = "none" /\ waiting = FALSE
  /\ copies = 0 /\ doubt = FALSE /\ notices = 0 /\ tries = 0

Claim ==
  /\ wire = "none" /\ tries < MaxTries
  /\ row = "pending" \/ (row = "sending" /\ waiting)
     \/ (row = "interrupted" /\ Mut = "resendInterrupted")
  /\ row' = "sending" /\ wire' = "flying" /\ waiting' = FALSE /\ tries' = tries + 1
  /\ UNCHANGED <<copies, doubt, notices>>

Arrive ==
  /\ wire = "flying"
  /\ wire' = "arrived" /\ copies' = copies + 1
  /\ UNCHANGED <<row, waiting, doubt, notices, tries>>

Confirm ==
  /\ wire = "arrived" /\ row = "sending"
  /\ row' = "delivered" /\ wire' = "none"
  /\ UNCHANGED <<waiting, copies, doubt, notices, tries>>

FailBeforeArrival ==
  /\ wire = "flying"
  /\ wire' = "none" /\ waiting' = TRUE
  /\ row' = IF Mut = "waitWhileSending" THEN "sending" ELSE "pending"
  /\ UNCHANGED <<copies, doubt, notices, tries>>

\* The server dies and the next one finds the row.
CrashAndReconcile ==
  /\ row \in {"pending", "sending"}
  /\ row' = IF row = "sending" THEN "interrupted" ELSE "pending"
  /\ doubt' = (doubt \/ wire # "none")
  /\ notices' = IF row = "sending" /\ Mut # "silentInterrupt" THEN 1 ELSE notices
  /\ wire' = "none" /\ waiting' = FALSE
  /\ UNCHANGED <<copies, tries>>

Next == Claim \/ Arrive \/ Confirm \/ FailBeforeArrival \/ CrashAndReconcile \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

OnlyRealDoubtInterrupts == row = "interrupted" => doubt
LostMessageIsTold == (row = "interrupted" /\ copies = 0) => notices = 1
AtMostOneCopy == copies <= 1

====
