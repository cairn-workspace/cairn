---- MODULE DualViewQuestionSync ----
EXTENDS Naturals, FiniteSets

(*
 * DualViewQuestionSync models one pending ask_user / merge-confirmation card
 * owned by Chief threadId ("chief-1") and linked to a todo whose worker
 * sessionId ("worker-1") is distinct from the Chief threadId.
 *
 * Three views observe the same card concurrently:
 *   - "main": Main Coordinator conversation
 *   - "taskTab": Right-panel TaskThreadTab
 *   - "workerPane": Center-pane worker ConversationPane
 *
 * Mut is the single mutation constant for negative controls:
 *   - "none": faithful client state machine
 *   - "skipOptimisticSettle": breaks CrossViewConsistency by skipping shared
 *     settledQuestions update when answering from one view
 *   - "sendBothChoicesAndText": breaks AnswerPayloadXorInvariant by emitting
 *     both choices and text in merge-revise feedback
 *   - "useWorkerBuildIdAsThreadId": breaks AnswerRoutesToChiefThread by
 *     sending answers to the worker buildId instead of the Chief threadId
 *)
CONSTANTS Mut

Views == {"main", "taskTab", "workerPane"}
ChiefThread == "chief-1"
WorkerSession == "worker-1"

VARIABLES
  serverStatus,       \* "pending" | "answered" | "cancelled" | "superseded"
  optimisticSettled,  \* "none" | "answered" | "dismissed"
  reviseMode,         \* BOOLEAN: inline merge-revise feedback active
  inFlight,           \* BOOLEAN: HTTP answer/cancel request in flight
  inFlightKind,       \* "none" | "answer" | "dismiss"
  lastTargetThread,   \* "none" | ChiefThread | WorkerSession
  lastPayloadShape    \* "none" | "choicesOnly" | "textOnly" | "both"

vars == <<
  serverStatus,
  optimisticSettled,
  reviseMode,
  inFlight,
  inFlightKind,
  lastTargetThread,
  lastPayloadShape
>>

TypeOK ==
  /\ serverStatus \in {"pending", "answered", "cancelled", "superseded"}
  /\ optimisticSettled \in {"none", "answered", "dismissed"}
  /\ reviseMode \in BOOLEAN
  /\ inFlight \in BOOLEAN
  /\ inFlightKind \in {"none", "answer", "dismiss"}
  /\ lastTargetThread \in {"none", ChiefThread, WorkerSession}
  /\ lastPayloadShape \in {"none", "choicesOnly", "textOnly", "both"}

(* Whether a view displays the card as pending. *)
ViewShowsPending(v) ==
  /\ serverStatus = "pending"
  /\ IF Mut = "skipOptimisticSettle"
     THEN v = "main" /\ optimisticSettled = "none"
     ELSE optimisticSettled = "none"

TargetThread ==
  IF Mut = "useWorkerBuildIdAsThreadId" THEN WorkerSession ELSE ChiefThread

Init ==
  /\ serverStatus = "pending"
  /\ optimisticSettled = "none"
  /\ reviseMode = FALSE
  /\ inFlight = FALSE
  /\ inFlightKind = "none"
  /\ lastTargetThread = "none"
  /\ lastPayloadShape = "none"

(* Answer a normal option or plain revise send-back from any view. *)
AnswerChoicesFromView(v) ==
  /\ ViewShowsPending(v)
  /\ ~inFlight
  /\ optimisticSettled' = IF Mut = "skipOptimisticSettle" THEN "none" ELSE "answered"
  /\ reviseMode' = FALSE
  /\ inFlight' = TRUE
  /\ inFlightKind' = "answer"
  /\ lastTargetThread' = TargetThread
  /\ lastPayloadShape' = "choicesOnly"
  /\ UNCHANGED serverStatus

(* Enter inline revise-feedback mode when user picks the revise option. *)
StartRevise(v) ==
  /\ ViewShowsPending(v)
  /\ ~inFlight
  /\ ~reviseMode
  /\ reviseMode' = TRUE
  /\ UNCHANGED <<serverStatus, optimisticSettled, inFlight, inFlightKind, lastTargetThread, lastPayloadShape>>

(* Exit revise-feedback mode cleanly without cancelling the card. *)
CancelRevise ==
  /\ reviseMode
  /\ ~inFlight
  /\ reviseMode' = FALSE
  /\ UNCHANGED <<serverStatus, optimisticSettled, inFlight, inFlightKind, lastTargetThread, lastPayloadShape>>

(* Submit typed merge-revise feedback from any view. *)
SubmitReviseWithFeedback(v) ==
  /\ ViewShowsPending(v)
  /\ reviseMode
  /\ ~inFlight
  /\ optimisticSettled' = IF Mut = "skipOptimisticSettle" THEN "none" ELSE "answered"
  /\ reviseMode' = FALSE
  /\ inFlight' = TRUE
  /\ inFlightKind' = "answer"
  /\ lastTargetThread' = TargetThread
  /\ lastPayloadShape' = IF Mut = "sendBothChoicesAndText" THEN "both" ELSE "textOnly"
  /\ UNCHANGED serverStatus

(* Submit plain revise send-back (no typed feedback). *)
SubmitPlainRevise(v) ==
  /\ ViewShowsPending(v)
  /\ reviseMode
  /\ ~inFlight
  /\ optimisticSettled' = IF Mut = "skipOptimisticSettle" THEN "none" ELSE "answered"
  /\ reviseMode' = FALSE
  /\ inFlight' = TRUE
  /\ inFlightKind' = "answer"
  /\ lastTargetThread' = TargetThread
  /\ lastPayloadShape' = "choicesOnly"
  /\ UNCHANGED serverStatus

(* Dismiss/skip the card from any view. *)
DismissFromView(v) ==
  /\ ViewShowsPending(v)
  /\ ~reviseMode
  /\ ~inFlight
  /\ optimisticSettled' = IF Mut = "skipOptimisticSettle" THEN "none" ELSE "dismissed"
  /\ inFlight' = TRUE
  /\ inFlightKind' = "dismiss"
  /\ lastTargetThread' = TargetThread
  /\ lastPayloadShape' = "none"
  /\ UNCHANGED <<serverStatus, reviseMode>>

(* Server confirms the in-flight answer/dismiss request. *)
ServerConfirm ==
  /\ inFlight
  /\ inFlight' = FALSE
  /\ serverStatus' = IF inFlightKind = "answer" THEN "answered" ELSE "cancelled"
  /\ inFlightKind' = "none"
  /\ UNCHANGED <<optimisticSettled, reviseMode, lastTargetThread, lastPayloadShape>>

(* Server rejects the in-flight request and rolls back optimistic settle. *)
ServerReject ==
  /\ inFlight
  /\ inFlight' = FALSE
  /\ inFlightKind' = "none"
  /\ optimisticSettled' = IF Mut = "keepSettledOnReject" THEN optimisticSettled ELSE "none"
  /\ UNCHANGED <<serverStatus, reviseMode, lastTargetThread, lastPayloadShape>>

(* Owner sends a direct message into the task thread, superseding the card. *)
SupersedeByDiscussion ==
  /\ serverStatus = "pending"
  /\ ~inFlight
  /\ serverStatus' = "superseded"
  /\ optimisticSettled' = "none"
  /\ reviseMode' = FALSE
  /\ UNCHANGED <<inFlight, inFlightKind, lastTargetThread, lastPayloadShape>>

Next ==
  \/ \E v \in Views :
       AnswerChoicesFromView(v)
       \/ StartRevise(v)
       \/ SubmitReviseWithFeedback(v)
       \/ SubmitPlainRevise(v)
       \/ DismissFromView(v)
  \/ CancelRevise
  \/ ServerConfirm
  \/ ServerReject
  \/ SupersedeByDiscussion

Spec == Init /\ [][Next]_vars

(* Safety: once any view starts answering/dismissing, every view hides the pending card. *)
CrossViewConsistency ==
  (inFlight \/ optimisticSettled # "none") =>
    \A v \in Views : ~ViewShowsPending(v)

(* Safety: every HTTP answer or cancel routes to the owning Chief threadId. *)
AnswerRoutesToChiefThread ==
  lastTargetThread # "none" => lastTargetThread = ChiefThread

(* Safety: every answer payload obeys askUserAnswerSchema (choices XOR text). *)
AnswerPayloadXorInvariant ==
  lastPayloadShape \in {"none", "choicesOnly", "textOnly"}

(* Safety: once no request is in flight and server is still pending, optimistic settle is cleared. *)
RejectRestoresBothViews ==
  (~inFlight /\ serverStatus = "pending") =>
    (optimisticSettled = "none" /\ \A v \in Views : ViewShowsPending(v))

====
