---- MODULE QuestionPanelDefer ----
\* Layer 1 model for QuestionPanel late attachment sync and collapse-to-defer.
\* Mut selects "none" or a negative control:
\* - "dropAttachmentSync": ignores attachment version updates on same requestId.
\* - "interceptWhenCollapsed": treats Enter/send as answering even when collapsed.
\* - "cancelDeferredOnSend": cancels deferred question when owner sends a new message.
\* - "closeDeferredOnRestart": restart sweep closes questions marked deferredAt.

EXTENDS Naturals

CONSTANTS Mut

VARIABLES
  cardId,
  status,
  serverAttVer,
  clientAttVer,
  collapsed,
  deferred,
  lastAction

vars == <<cardId, status, serverAttVer, clientAttVer, collapsed, deferred, lastAction>>

TypeOK ==
  /\ cardId \in 0..2
  /\ status \in {"none", "pending", "answered", "cancelled"}
  /\ serverAttVer \in 0..2
  /\ clientAttVer \in 0..2
  /\ collapsed \in BOOLEAN
  /\ deferred \in BOOLEAN
  /\ lastAction \in {"init", "arrive", "bind", "toggle", "send", "answer", "restart", "newCard"}

Init ==
  /\ cardId = 0
  /\ status = "none"
  /\ serverAttVer = 0
  /\ clientAttVer = 0
  /\ collapsed = FALSE
  /\ deferred = FALSE
  /\ lastAction = "init"

ArriveCard ==
  /\ cardId = 0
  /\ cardId' = 1
  /\ status' = "pending"
  /\ serverAttVer' = 0
  /\ clientAttVer' = 0
  /\ collapsed' = FALSE
  /\ deferred' = FALSE
  /\ lastAction' = "arrive"

BindAttachments ==
  /\ status = "pending"
  /\ serverAttVer < 2
  /\ serverAttVer' = serverAttVer + 1
  /\ clientAttVer' = IF Mut = "dropAttachmentSync" THEN clientAttVer ELSE serverAttVer + 1
  /\ UNCHANGED <<cardId, status, collapsed, deferred>>
  /\ lastAction' = "bind"

ToggleCollapse ==
  /\ status = "pending"
  /\ collapsed' = ~collapsed
  /\ UNCHANGED <<cardId, status, serverAttVer, clientAttVer, deferred>>
  /\ lastAction' = "toggle"

SendOwnerMessage ==
  /\ status = "pending"
  /\ IF collapsed
       THEN
         /\ IF Mut = "interceptWhenCollapsed"
              THEN /\ status' = "answered"
                   /\ deferred' = FALSE
              ELSE /\ IF Mut = "cancelDeferredOnSend"
                        THEN /\ status' = "cancelled"
                             /\ deferred' = FALSE
                        ELSE /\ status' = "pending"
                             /\ deferred' = TRUE
       ELSE
         /\ status' = "cancelled"
         /\ deferred' = FALSE
  /\ UNCHANGED <<cardId, serverAttVer, clientAttVer, collapsed>>
  /\ lastAction' = "send"

AnswerCard ==
  /\ status = "pending"
  /\ ~collapsed
  /\ status' = "answered"
  /\ UNCHANGED <<cardId, serverAttVer, clientAttVer, collapsed, deferred>>
  /\ lastAction' = "answer"

ServerRestart ==
  /\ status = "pending"
  /\ deferred
  /\ IF Mut = "closeDeferredOnRestart"
       THEN status' = "cancelled"
       ELSE status' = "pending"
  /\ UNCHANGED <<cardId, serverAttVer, clientAttVer, collapsed, deferred>>
  /\ lastAction' = "restart"

NewCard ==
  /\ cardId = 1
  /\ cardId' = 2
  /\ status' = "pending"
  /\ serverAttVer' = 0
  /\ clientAttVer' = 0
  /\ collapsed' = FALSE
  /\ deferred' = FALSE
  /\ lastAction' = "newCard"

Next ==
  \/ ArriveCard
  \/ BindAttachments
  \/ ToggleCollapse
  \/ SendOwnerMessage
  \/ AnswerCard
  \/ ServerRestart
  \/ NewCard

Spec == Init /\ [][Next]_vars

AttachmentsSynced == status = "pending" => clientAttVer = serverAttVer

CollapsedSendDefers ==
  (lastAction = "send" /\ collapsed) => (status = "pending" /\ deferred)

DeferredSurvivesRestart ==
  (lastAction = "restart" /\ deferred) => status = "pending"

====
