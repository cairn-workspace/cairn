---- MODULE ReplyUiStateFeedback ----
\* Client ReplyUi dirty-state feedback lifecycle across multiple conversations
\* and multiple cards within a conversation:
\* - Only user-triggered state changes mark a card slot dirty and update lastCard[c].
\* - Re-rendering an older card (scroll / layout pass) never clears a newer card's
\*   dirty state and never hijacks latestMsg[c].
\* - Direct main-input send injects at most the single latest dirty card for that
\*   conversation and clears it immediately.
\* - Clicking a card's draft/send button consumes and clears dirty for the whole
\*   session so a following main-input send cannot double-inject it.
\* - A new assistant reply or switching conversations expires pending dirty feedback.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "rerenderClearsDirty"  memoryOf on an old card wipes dirty & hijacks latestMsg (breaks OldRerenderPreservesDirty)
\*   "skipConsumeOnButton"  button draft/send leaves dirty unconsumed (breaks NoDoubleInjectAfterButton)
\*   "noExpireOnReply"      new assistant reply keeps old dirty feedback (breaks NoGhostAfterReply)
\*   "noExpireOnSwitch"     switching conversation keeps prior conv dirty feedback (breaks NoStaleCardAfterSwitch)

EXTENDS Naturals

CONSTANT Mut

Convs == {"c1", "c2"}
Msgs == {"m1", "m2"}
Cards == Msgs \cup {"none"}

VARIABLES
  activeConv,
  latestMsg,
  dirty,
  lastCard,
  staleLeaked,
  ghostLeaked,
  doubleInjected,
  crossConvLeaked,
  oldRerenderCorrupted

vars == <<
  activeConv,
  latestMsg,
  dirty,
  lastCard,
  staleLeaked,
  ghostLeaked,
  doubleInjected,
  crossConvLeaked,
  oldRerenderCorrupted
>>

Init ==
  /\ activeConv = "c1"
  /\ latestMsg = [c \in Convs |-> "m2"]
  /\ dirty = [c \in Convs |-> [m \in Msgs |-> FALSE]]
  /\ lastCard = [c \in Convs |-> "none"]
  /\ staleLeaked = FALSE
  /\ ghostLeaked = FALSE
  /\ doubleInjected = FALSE
  /\ crossConvLeaked = FALSE
  /\ oldRerenderCorrupted = FALSE

SetDirty(c, m) ==
  /\ c = activeConv
  /\ dirty' = [dirty EXCEPT ![c][m] = TRUE]
  /\ lastCard' = [lastCard EXCEPT ![c] = m]
  /\ UNCHANGED <<activeConv, latestMsg, staleLeaked, ghostLeaked, doubleInjected, crossConvLeaked, oldRerenderCorrupted>>

RerenderOldCard(c, m) ==
  /\ c = activeConv
  /\ m # latestMsg[c]
  /\ IF Mut = "rerenderClearsDirty"
       THEN /\ oldRerenderCorrupted' = (oldRerenderCorrupted \/ lastCard[c] = latestMsg[c])
            /\ latestMsg' = [latestMsg EXCEPT ![c] = m]
            /\ dirty' = [dirty EXCEPT ![c] = [k \in Msgs |-> IF k = m THEN dirty[c][k] ELSE FALSE]]
            /\ lastCard' = [lastCard EXCEPT ![c] = IF dirty[c][m] THEN m ELSE "none"]
       ELSE /\ UNCHANGED <<latestMsg, dirty, lastCard, oldRerenderCorrupted>>
  /\ UNCHANGED <<activeConv, staleLeaked, ghostLeaked, doubleInjected, crossConvLeaked>>

CardButton(c, m) ==
  /\ c = activeConv
  /\ IF Mut = "skipConsumeOnButton"
       THEN /\ doubleInjected' = (doubleInjected \/ lastCard[c] # "none")
            /\ UNCHANGED <<dirty, lastCard>>
       ELSE /\ dirty' = [dirty EXCEPT ![c] = [k \in Msgs |-> FALSE]]
            /\ lastCard' = [lastCard EXCEPT ![c] = "none"]
            /\ UNCHANGED doubleInjected
  /\ UNCHANGED <<activeConv, latestMsg, staleLeaked, ghostLeaked, crossConvLeaked, oldRerenderCorrupted>>

MainInputSend(c) ==
  /\ (c = activeConv \/ Mut = "leakCrossConv")
  /\ IF Mut = "leakCrossConv" /\ c # activeConv /\ lastCard[activeConv] # "none"
       THEN /\ crossConvLeaked' = TRUE
            /\ UNCHANGED <<dirty, lastCard>>
       ELSE LET chosen == lastCard[c] IN
            /\ IF chosen # "none" /\ dirty[c][chosen]
                 THEN /\ dirty' = [dirty EXCEPT ![c] = [k \in Msgs |-> FALSE]]
                      /\ lastCard' = IF Mut = "keepLastCardOnSend" THEN lastCard ELSE [lastCard EXCEPT ![c] = "none"]
                      /\ UNCHANGED crossConvLeaked
                 ELSE UNCHANGED <<dirty, lastCard, crossConvLeaked>>
  /\ UNCHANGED <<activeConv, latestMsg, staleLeaked, ghostLeaked, doubleInjected, oldRerenderCorrupted>>

NewAssistantReply(c, m) ==
  /\ m # latestMsg[c]
  /\ latestMsg' = [latestMsg EXCEPT ![c] = m]
  /\ IF Mut = "noExpireOnReply"
       THEN /\ ghostLeaked' = (ghostLeaked \/ lastCard[c] # "none")
            /\ UNCHANGED <<dirty, lastCard>>
       ELSE /\ dirty' = [dirty EXCEPT ![c] = [k \in Msgs |-> FALSE]]
            /\ lastCard' = [lastCard EXCEPT ![c] = "none"]
            /\ UNCHANGED ghostLeaked
  /\ UNCHANGED <<activeConv, staleLeaked, doubleInjected, crossConvLeaked, oldRerenderCorrupted>>

SwitchConv(next) ==
  /\ next # activeConv
  /\ IF Mut = "noExpireOnSwitch"
       THEN /\ staleLeaked' = (staleLeaked \/ lastCard[activeConv] # "none")
            /\ UNCHANGED <<dirty, lastCard>>
       ELSE /\ dirty' = [dirty EXCEPT ![activeConv] = [k \in Msgs |-> FALSE]]
            /\ lastCard' = [lastCard EXCEPT ![activeConv] = "none"]
            /\ UNCHANGED staleLeaked
  /\ activeConv' = next
  /\ UNCHANGED <<latestMsg, ghostLeaked, doubleInjected, crossConvLeaked, oldRerenderCorrupted>>

Next ==
  \/ \E c \in Convs, m \in Msgs : SetDirty(c, m)
  \/ \E c \in Convs, m \in Msgs : RerenderOldCard(c, m)
  \/ \E c \in Convs, m \in Msgs : CardButton(c, m)
  \/ \E c \in Convs : MainInputSend(c)
  \/ \E c \in Convs, m \in Msgs : NewAssistantReply(c, m)
  \/ \E c \in Convs : SwitchConv(c)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ activeConv \in Convs
  /\ latestMsg \in [Convs -> Cards]
  /\ dirty \in [Convs -> [Msgs -> BOOLEAN]]
  /\ lastCard \in [Convs -> Cards]
  /\ staleLeaked \in BOOLEAN
  /\ ghostLeaked \in BOOLEAN
  /\ doubleInjected \in BOOLEAN
  /\ crossConvLeaked \in BOOLEAN
  /\ oldRerenderCorrupted \in BOOLEAN

OldRerenderPreservesDirty == ~oldRerenderCorrupted
NoCrossConvLeak == ~crossConvLeaked
NoStaleCardAfterSwitch == ~staleLeaked
NoGhostAfterReply == ~ghostLeaked
NoDoubleInjectAfterButton == ~doubleInjected
LastCardMatchesDirty ==
  \A c \in Convs : lastCard[c] = "none" \/ dirty[c][lastCard[c]]
====
