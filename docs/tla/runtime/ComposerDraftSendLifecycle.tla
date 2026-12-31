---- MODULE ComposerDraftSendLifecycle ----
\* Layer 1 model for the shared single-writer composer draft manager across
\* sibling scopes ("s1", "s2") and multiple mounted views ("main", "portal").
\*
\* Each scope tracks:
\* - draft: persisted authoritative draft ("empty" | "sent" | "new")
\* - serverDraft: remote server copy ("empty" | "sent" | "new")
\* - timerArmed: whether a debounced save timer is armed with the old draft
\* - sending: whether a send transaction is currently in flight
\* - sendGen: monotonic generation token distinguishing user edits during send
\* - editor: per-view text in {"main", "portal"}
\* - lastCommitted: whether the latest send for a scope committed without a newer edit
\*
\* Mut selects "none" or a negative control:
\* - "dualManagerUnsyncedTimer": sending clears the local editor/server, but an
\*   unsynced timer fires during/after send and writes "sent" back to server and views.
\* - "noSendGuardOnLoad": a stale server load/activate overwrites the cleared
\*   editor during an in-flight send.
\* - "commitWipesNewDraft": committing an older send unconditionally clears a
\*   newer draft typed while the send was in flight.

EXTENDS Naturals

CONSTANTS Mut

Scopes == {"s1", "s2"}
Views == {"main", "portal"}

VARIABLES
  draft,
  serverDraft,
  timerArmed,
  sending,
  sendGen,
  typedDuringSend,
  editor,
  committedEmpty,
  staleLoadReady

vars == <<draft, serverDraft, timerArmed, sending, sendGen, typedDuringSend, editor, committedEmpty, staleLoadReady>>

TypeOK ==
  /\ draft \in [Scopes -> {"empty", "sent", "new"}]
  /\ serverDraft \in [Scopes -> {"empty", "sent", "new"}]
  /\ timerArmed \in [Scopes -> BOOLEAN]
  /\ sending \in [Scopes -> BOOLEAN]
  /\ sendGen \in [Scopes -> 0..2]
  /\ typedDuringSend \in [Scopes -> BOOLEAN]
  /\ editor \in [Scopes -> [Views -> {"empty", "sent", "new"}]]
  /\ committedEmpty \in [Scopes -> BOOLEAN]
  /\ staleLoadReady \in [Scopes -> BOOLEAN]

Init ==
  /\ draft = [s \in Scopes |-> "empty"]
  /\ serverDraft = [s \in Scopes |-> "empty"]
  /\ timerArmed = [s \in Scopes |-> FALSE]
  /\ sending = [s \in Scopes |-> FALSE]
  /\ sendGen = [s \in Scopes |-> 0]
  /\ typedDuringSend = [s \in Scopes |-> FALSE]
  /\ editor = [s \in Scopes |-> [v \in Views |-> "empty"]]
  /\ committedEmpty = [s \in Scopes |-> FALSE]
  /\ staleLoadReady = [s \in Scopes |-> FALSE]

EditInitial(s) ==
  /\ ~sending[s]
  /\ draft[s] = "empty"
  /\ ~committedEmpty[s]
  /\ draft' = [draft EXCEPT ![s] = "sent"]
  /\ timerArmed' = [timerArmed EXCEPT ![s] = TRUE]
  /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "sent"]]
  /\ staleLoadReady' = [staleLoadReady EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<serverDraft, sending, sendGen, typedDuringSend, committedEmpty>>

TimerFlush(s) ==
  /\ timerArmed[s]
  /\ IF Mut = "dualManagerUnsyncedTimer"
       THEN /\ serverDraft' = [serverDraft EXCEPT ![s] = "sent"]
            /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "sent"]]
            /\ timerArmed' = [timerArmed EXCEPT ![s] = FALSE]
       ELSE /\ ~sending[s]
            /\ serverDraft' = [serverDraft EXCEPT ![s] = draft[s]]
            /\ timerArmed' = [timerArmed EXCEPT ![s] = FALSE]
            /\ UNCHANGED editor
  /\ UNCHANGED <<draft, sending, sendGen, typedDuringSend, committedEmpty, staleLoadReady>>

BeginSend(s) ==
  /\ ~sending[s]
  /\ draft[s] = "sent"
  /\ sending' = [sending EXCEPT ![s] = TRUE]
  /\ sendGen' = [sendGen EXCEPT ![s] = IF @ < 2 THEN @ + 1 ELSE @]
  /\ typedDuringSend' = [typedDuringSend EXCEPT ![s] = FALSE]
  /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "empty"]]
  /\ timerArmed' = IF Mut = "dualManagerUnsyncedTimer"
                     THEN timerArmed
                     ELSE [timerArmed EXCEPT ![s] = FALSE]
  /\ staleLoadReady' = IF Mut = "noSendGuardOnLoad"
                         THEN staleLoadReady
                         ELSE [staleLoadReady EXCEPT ![s] = FALSE]
  /\ committedEmpty' = [committedEmpty EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<draft, serverDraft>>

UserTypeDuringSend(s) ==
  /\ sending[s]
  /\ ~typedDuringSend[s]
  /\ typedDuringSend' = [typedDuringSend EXCEPT ![s] = TRUE]
  /\ draft' = [draft EXCEPT ![s] = "new"]
  /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "new"]]
  /\ timerArmed' = [timerArmed EXCEPT ![s] = TRUE]
  /\ staleLoadReady' = [staleLoadReady EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<serverDraft, sending, sendGen, committedEmpty>>

BootstrapActivate(s) ==
  /\ staleLoadReady[s]
  /\ IF sending[s] /\ Mut = "noSendGuardOnLoad"
       THEN /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "sent"]]
            /\ staleLoadReady' = [staleLoadReady EXCEPT ![s] = FALSE]
       ELSE IF sending[s] /\ ~typedDuringSend[s]
       THEN /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "empty"]]
            /\ staleLoadReady' = [staleLoadReady EXCEPT ![s] = FALSE]
       ELSE /\ ~sending[s]
            /\ staleLoadReady' = [staleLoadReady EXCEPT ![s] = FALSE]
            /\ UNCHANGED editor
  /\ UNCHANGED <<draft, serverDraft, timerArmed, sending, sendGen, typedDuringSend, committedEmpty>>

CommitSend(s) ==
  /\ sending[s]
  /\ sending' = [sending EXCEPT ![s] = FALSE]
  /\ IF typedDuringSend[s] /\ Mut # "commitWipesNewDraft"
       THEN /\ UNCHANGED <<draft, serverDraft, editor, committedEmpty, timerArmed, staleLoadReady>>
       ELSE /\ draft' = [draft EXCEPT ![s] = "empty"]
            /\ serverDraft' = [serverDraft EXCEPT ![s] = "empty"]
            /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "empty"]]
            /\ timerArmed' = IF Mut = "dualManagerUnsyncedTimer"
                               THEN timerArmed
                               ELSE [timerArmed EXCEPT ![s] = FALSE]
            /\ staleLoadReady' = [staleLoadReady EXCEPT ![s] = FALSE]
            /\ committedEmpty' = [committedEmpty EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<sendGen, typedDuringSend>>

AbortSend(s) ==
  /\ sending[s]
  /\ sending' = [sending EXCEPT ![s] = FALSE]
  /\ IF ~typedDuringSend[s]
       THEN /\ draft' = [draft EXCEPT ![s] = "sent"]
            /\ editor' = [editor EXCEPT ![s] = [v \in Views |-> "sent"]]
            /\ timerArmed' = [timerArmed EXCEPT ![s] = TRUE]
       ELSE /\ UNCHANGED <<draft, editor, timerArmed>>
  /\ UNCHANGED <<serverDraft, sendGen, typedDuringSend, committedEmpty, staleLoadReady>>

Next ==
  \E s \in Scopes :
    \/ EditInitial(s)
    \/ TimerFlush(s)
    \/ BeginSend(s)
    \/ UserTypeDuringSend(s)
    \/ BootstrapActivate(s)
    \/ CommitSend(s)
    \/ AbortSend(s)

Spec == Init /\ [][Next]_vars

NoResurrectionAfterCommit ==
  \A s \in Scopes :
    (committedEmpty[s] /\ ~typedDuringSend[s]) =>
      /\ serverDraft[s] = "empty"
      /\ \A v \in Views : editor[s][v] = "empty"

NoStaleLoadDuringSend ==
  \A s \in Scopes :
    (sending[s] /\ ~typedDuringSend[s]) =>
      \A v \in Views : editor[s][v] = "empty"

InFlightEditPreserved ==
  \A s \in Scopes :
    (typedDuringSend[s] /\ ~sending[s]) =>
      /\ draft[s] = "new"
      /\ \A v \in Views : editor[s][v] = "new"

====
