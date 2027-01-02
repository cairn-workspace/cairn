---- MODULE WatchKeepsWaiting ----
EXTENDS Naturals

(*
 * When a Worker's turn ends, does the Coordinator hear of it?
 *
 * A watch starts turns by itself while a task waits, for example for the checks
 * of its pull request. Such a turn that goes on waiting stays in the task. All
 * other turns reach the Coordinator: the wait is over, the Worker needs the
 * user, somebody wrote to the task, or the user is asked to merge a commit that
 * is no longer the newest one.
 *
 * Mut selects a negative control (baseline: "none"):
 *   - "reportEveryWait": a turn that goes on waiting is reported as well.
 *   - "quietAfterWait": a turn a watch started is never reported.
 *   - "quietForWriter": a turn is quiet although somebody wrote to the task.
 *   - "keepOutdatedCard": a new commit under an open merge question is quiet.
 *)
CONSTANT Mut

MaxTurns == 4

VARIABLES turns, running, started, written, armed, needsUser, head, cardHead, told, askedOver

vars == <<turns, running, started, written, armed, needsUser, head, cardHead, told, askedOver>>

Init ==
  /\ turns = 0
  /\ running = FALSE
  /\ started = "person"
  /\ written = FALSE
  /\ armed = FALSE
  /\ needsUser = FALSE
  /\ head = 0
  /\ cardHead = 0
  /\ told = TRUE
  /\ askedOver = FALSE

Start(by) ==
  /\ ~running
  /\ turns < MaxTurns
  /\ by = "watch" => armed
  /\ running' = TRUE
  /\ turns' = turns + 1
  /\ started' = by
  /\ written' = (by = "person")
  /\ needsUser' = FALSE
  /\ armed' \in (IF by = "watch" THEN {TRUE, FALSE} ELSE {armed})
  /\ UNCHANGED <<head, cardHead, told, askedOver>>

WriteDuringTurn ==
  /\ running
  /\ written' = TRUE
  /\ UNCHANGED <<turns, running, started, armed, needsUser, head, cardHead, told, askedOver>>

Commit ==
  /\ running
  /\ head < 2
  /\ head' = head + 1
  /\ UNCHANGED <<turns, running, started, written, armed, needsUser, cardHead, told, askedOver>>

Arm ==
  /\ running
  /\ armed' = TRUE
  /\ UNCHANGED <<turns, running, started, written, needsUser, head, cardHead, told, askedOver>>

Outdated(h) == cardHead /= 0 /\ cardHead /= h

Quiet(needs) ==
  CASE Mut = "reportEveryWait" -> FALSE
    [] Mut = "quietAfterWait" -> started = "watch" /\ ~written /\ ~needs
    [] Mut = "quietForWriter" -> armed /\ ~needs /\ ~Outdated(head)
    [] Mut = "keepOutdatedCard" -> started = "watch" /\ ~written /\ armed /\ ~needs
    [] OTHER -> started = "watch" /\ ~written /\ armed /\ ~needs /\ ~Outdated(head)

(* A report on a commit that is not merged yet asks the user about exactly that commit. *)
End(needs) ==
  /\ running
  /\ running' = FALSE
  /\ needsUser' = needs
  /\ told' = ~Quiet(needs)
  /\ cardHead' = IF ~Quiet(needs) THEN head ELSE cardHead
  /\ askedOver' = (askedOver \/ (~Quiet(needs) /\ started = "watch" /\ ~written /\ armed /\ ~needs /\ ~Outdated(head)))
  /\ UNCHANGED <<turns, started, written, armed, head>>

Next ==
  \/ \E by \in {"person", "watch"} : Start(by)
  \/ WriteDuringTurn
  \/ Commit
  \/ Arm
  \/ \E needs \in BOOLEAN : End(needs)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ turns \in 0..MaxTurns
  /\ started \in {"person", "watch"}
  /\ head \in 0..2
  /\ cardHead \in 0..2

NoReportAboutWaiting == ~askedOver

EndOfWaitIsTold == (~running /\ turns > 0 /\ ~armed) => told

WriterIsAnswered == (~running /\ turns > 0 /\ written) => told

UserNeedIsTold == (~running /\ needsUser) => told

MergeQuestionIsCurrent == ~running => (cardHead = 0 \/ cardHead = head)
====
