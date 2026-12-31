---- MODULE TeamStreamOarMultiplex ----
\* Multiplexed OAR session record subscriptions over a single team WebSocket:
\* per-session generation guards reject stale async replay after unsubscribe or
\* close, team/device auth is re-verified on every oar.subscribe frame, and
\* replay-to-live handoff enforces strictly increasing globalSeq delivery.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "noGenGuard"      async replay ignores generation/active check after unsub
\*   "noAuthCheck"     oar.subscribe skips cross-team or revoked-device check
\*   "noReplayDedupe"       delivery skips globalSeq > lastSentSeq deduplication
\*   "leakListenerOnUnsub"  unsubscribe clears subActive without detaching listenerAttached

EXTENDS Naturals

CONSTANT Mut, MaxSeq, MaxGen

VARIABLES
  wsOpen, deviceRevoked, subActive, subGen, replaying, replayGen,
  listenerAttached, storeSeq, lastSentSeq,
  staleDelivered, unauthDelivered, dupOrOutOfOrder

vars == <<
  wsOpen, deviceRevoked, subActive, subGen, replaying, replayGen,
  listenerAttached, storeSeq, lastSentSeq,
  staleDelivered, unauthDelivered, dupOrOutOfOrder
>>

Init ==
  /\ wsOpen = TRUE
  /\ deviceRevoked = FALSE
  /\ subActive = FALSE
  /\ subGen = 0
  /\ replaying = FALSE
  /\ replayGen = 0
  /\ listenerAttached = FALSE
  /\ storeSeq = 0
  /\ lastSentSeq = 0
  /\ staleDelivered = FALSE
  /\ unauthDelivered = FALSE
  /\ dupOrOutOfOrder = FALSE

StoreAppend ==
  /\ storeSeq < MaxSeq
  /\ storeSeq' = storeSeq + 1
  /\ UNCHANGED <<
       wsOpen, deviceRevoked, subActive, subGen, replaying, replayGen,
       listenerAttached, lastSentSeq, staleDelivered, unauthDelivered, dupOrOutOfOrder
     >>

RevokeDevice ==
  /\ ~deviceRevoked
  /\ deviceRevoked' = TRUE
  /\ UNCHANGED <<
       wsOpen, subActive, subGen, replaying, replayGen, listenerAttached,
       storeSeq, lastSentSeq, staleDelivered, unauthDelivered, dupOrOutOfOrder
     >>

SubscribeAuth ==
  /\ wsOpen
  /\ subGen < MaxGen
  /\ IF deviceRevoked
       THEN IF Mut = "noAuthCheck"
              THEN /\ unauthDelivered' = TRUE
                   /\ UNCHANGED <<
                        wsOpen, deviceRevoked, subActive, subGen, replaying, replayGen,
                        listenerAttached, storeSeq, lastSentSeq, staleDelivered, dupOrOutOfOrder
                      >>
              ELSE /\ wsOpen' = FALSE
                   /\ subActive' = FALSE
                   /\ listenerAttached' = FALSE
                   /\ UNCHANGED <<
                        deviceRevoked, subGen, replaying, replayGen, storeSeq, lastSentSeq,
                        staleDelivered, unauthDelivered, dupOrOutOfOrder
                      >>
       ELSE /\ subGen' = subGen + 1
            /\ subActive' = TRUE
            /\ replaying' = TRUE
            /\ replayGen' = subGen + 1
            /\ listenerAttached' = TRUE
            /\ UNCHANGED <<
                 wsOpen, deviceRevoked, storeSeq, lastSentSeq,
                 staleDelivered, unauthDelivered, dupOrOutOfOrder
               >>

SubscribeCrossTeam ==
  /\ wsOpen
  /\ Mut = "noAuthCheck"
  /\ unauthDelivered' = TRUE
  /\ UNCHANGED <<
       wsOpen, deviceRevoked, subActive, subGen, replaying, replayGen,
       listenerAttached, storeSeq, lastSentSeq, staleDelivered, dupOrOutOfOrder
     >>

Unsubscribe ==
  /\ wsOpen
  /\ subActive
  /\ subActive' = FALSE
  /\ listenerAttached' = IF Mut = "leakListenerOnUnsub" THEN listenerAttached ELSE FALSE
  /\ subGen' = IF subGen < MaxGen THEN subGen + 1 ELSE subGen
  /\ UNCHANGED <<
       wsOpen, deviceRevoked, replaying, replayGen, storeSeq, lastSentSeq,
       staleDelivered, unauthDelivered, dupOrOutOfOrder
     >>

FinishReplay(seq) ==
  /\ replaying
  /\ seq \in 1..storeSeq
  /\ replaying' = FALSE
  /\ IF wsOpen /\ subActive /\ replayGen = subGen
       THEN IF Mut = "noReplayDedupe"
              THEN /\ dupOrOutOfOrder' = (dupOrOutOfOrder \/ seq <= lastSentSeq)
                   /\ lastSentSeq' = seq
                   /\ UNCHANGED <<
                        wsOpen, deviceRevoked, subActive, subGen, replayGen,
                        listenerAttached, storeSeq, staleDelivered, unauthDelivered
                      >>
              ELSE /\ lastSentSeq' = IF seq > lastSentSeq THEN seq ELSE lastSentSeq
                   /\ UNCHANGED <<
                        wsOpen, deviceRevoked, subActive, subGen, replayGen,
                        listenerAttached, storeSeq, staleDelivered, unauthDelivered, dupOrOutOfOrder
                      >>
       ELSE IF Mut = "noGenGuard"
              THEN /\ staleDelivered' = TRUE
                   /\ UNCHANGED <<
                        wsOpen, deviceRevoked, subActive, subGen, replayGen,
                        listenerAttached, storeSeq, lastSentSeq, unauthDelivered, dupOrOutOfOrder
                      >>
              ELSE UNCHANGED <<
                     wsOpen, deviceRevoked, subActive, subGen, replayGen,
                     listenerAttached, storeSeq, lastSentSeq, staleDelivered, unauthDelivered, dupOrOutOfOrder
                   >>

LivePush(seq) ==
  /\ wsOpen
  /\ listenerAttached
  /\ ~replaying
  /\ seq \in 1..storeSeq
  /\ IF Mut = "noReplayDedupe"
       THEN /\ dupOrOutOfOrder' = (dupOrOutOfOrder \/ seq <= lastSentSeq)
            /\ lastSentSeq' = seq
       ELSE /\ seq > lastSentSeq
            /\ lastSentSeq' = seq
            /\ UNCHANGED dupOrOutOfOrder
  /\ UNCHANGED <<
       wsOpen, deviceRevoked, subActive, subGen, replaying, replayGen,
       listenerAttached, storeSeq, staleDelivered, unauthDelivered
     >>

CloseWs ==
  /\ wsOpen
  /\ wsOpen' = FALSE
  /\ subActive' = FALSE
  /\ listenerAttached' = FALSE
  /\ UNCHANGED <<
       deviceRevoked, subGen, replaying, replayGen, storeSeq, lastSentSeq,
       staleDelivered, unauthDelivered, dupOrOutOfOrder
     >>

Next ==
  \/ StoreAppend
  \/ RevokeDevice
  \/ SubscribeAuth
  \/ SubscribeCrossTeam
  \/ Unsubscribe
  \/ \E seq \in 1..MaxSeq : FinishReplay(seq)
  \/ \E seq \in 1..MaxSeq : LivePush(seq)
  \/ CloseWs

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ wsOpen \in BOOLEAN
  /\ deviceRevoked \in BOOLEAN
  /\ subActive \in BOOLEAN
  /\ subGen \in 0..MaxGen
  /\ replaying \in BOOLEAN
  /\ replayGen \in 0..MaxGen
  /\ listenerAttached \in BOOLEAN
  /\ storeSeq \in 0..MaxSeq
  /\ lastSentSeq \in 0..MaxSeq
  /\ staleDelivered \in BOOLEAN
  /\ unauthDelivered \in BOOLEAN
  /\ dupOrOutOfOrder \in BOOLEAN

NoLeakedListeners == (~wsOpen \/ ~subActive) => ~listenerAttached
NoStaleDeliveryAfterUnsub == ~staleDelivered
NoUnauthorizedDelivery == ~unauthDelivered
StrictlyMonotonicSeq == ~dupOrOutOfOrder
====
