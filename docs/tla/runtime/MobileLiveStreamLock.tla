---- MODULE MobileLiveStreamLock ----
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Holders == {"human", "agent"}
MaxGen == 3

VARIABLES sessionGen, lockFence, lockHolder, activeHolders, leaseState,
          tokens, acceptedInputs, handoffs, inflightFrames, renderedFrames

vars == <<sessionGen, lockFence, lockHolder, activeHolders, leaseState,
          tokens, acceptedInputs, handoffs, inflightFrames, renderedFrames>>

Init ==
  /\ sessionGen = 1
  /\ lockFence = 0
  /\ lockHolder = "none"
  /\ activeHolders = {}
  /\ leaseState = "free"
  /\ tokens = {}
  /\ acceptedInputs = {}
  /\ handoffs = {}
  /\ inflightFrames = {}
  /\ renderedFrames = {}

AcquireLock(h) ==
  /\ lockFence < MaxGen
  /\ IF Mut = "allowDualHolder"
     THEN leaseState \in {"free", "expired", "revoked", "active"} /\ h \notin activeHolders
     ELSE leaseState \in {"free", "expired", "revoked"}
  /\ LET nextFence == lockFence + 1
     IN /\ lockFence' = nextFence
        /\ lockHolder' = h
        /\ activeHolders' = IF Mut = "allowDualHolder" THEN activeHolders \cup {h} ELSE {h}
        /\ leaseState' = "active"
        /\ tokens' = tokens \cup {[holder |-> h, fence |-> nextFence]}
        /\ UNCHANGED <<sessionGen, acceptedInputs, handoffs, inflightFrames, renderedFrames>>

HumanForceTakeover ==
  /\ leaseState = "active"
  /\ lockHolder = "agent"
  /\ lockFence < MaxGen
  /\ LET nextFence == IF Mut = "handoffReusesGen" THEN lockFence ELSE lockFence + 1
     IN /\ lockFence' = nextFence
        /\ lockHolder' = "human"
        /\ activeHolders' = {"human"}
        /\ leaseState' = "active"
        /\ tokens' = tokens \cup {[holder |-> "human", fence |-> nextFence]}
        /\ handoffs' = handoffs \cup {[oldFence |-> lockFence, newFence |-> nextFence]}
        /\ UNCHANGED <<sessionGen, acceptedInputs, inflightFrames, renderedFrames>>

ExpireLease ==
  /\ leaseState = "active"
  /\ leaseState' = "expired"
  /\ lockHolder' = "none"
  /\ activeHolders' = {}
  /\ UNCHANGED <<sessionGen, lockFence, tokens, acceptedInputs, handoffs, inflightFrames, renderedFrames>>

ReleaseLock(h) ==
  /\ leaseState = "active"
  /\ lockHolder = h
  /\ leaseState' = "revoked"
  /\ lockHolder' = "none"
  /\ activeHolders' = {}
  /\ UNCHANGED <<sessionGen, lockFence, tokens, acceptedInputs, handoffs, inflightFrames, renderedFrames>>

ForwardInput(tok) ==
  /\ tok \in tokens
  /\ LET validNow == leaseState = "active" /\ tok.holder = lockHolder /\ tok.fence = lockFence
     IN /\ (validNow \/ Mut = "acceptStaleToken")
        /\ acceptedInputs' = acceptedInputs \cup {[holder |-> tok.holder, fence |-> tok.fence, valid |-> validNow]}
        /\ UNCHANGED <<sessionGen, lockFence, lockHolder, activeHolders, leaseState, tokens, handoffs, inflightFrames, renderedFrames>>

EmitFrame ==
  /\ sessionGen \notin inflightFrames
  /\ inflightFrames' = inflightFrames \cup {sessionGen}
  /\ UNCHANGED <<sessionGen, lockFence, lockHolder, activeHolders, leaseState, tokens, acceptedInputs, handoffs, renderedFrames>>

SwitchSession ==
  /\ sessionGen < MaxGen
  /\ sessionGen' = sessionGen + 1
  /\ UNCHANGED <<lockFence, lockHolder, activeHolders, leaseState, tokens, acceptedInputs, handoffs, inflightFrames, renderedFrames>>

DeliverFrame(g) ==
  /\ g \in inflightFrames
  /\ inflightFrames' = inflightFrames \ {g}
  /\ IF g = sessionGen \/ Mut = "acceptStaleFrame"
     THEN renderedFrames' = renderedFrames \cup {[frameGen |-> g, curGen |-> sessionGen]}
     ELSE UNCHANGED renderedFrames
  /\ UNCHANGED <<sessionGen, lockFence, lockHolder, activeHolders, leaseState, tokens, acceptedInputs, handoffs>>

Next ==
  \/ \E h \in Holders : AcquireLock(h)
  \/ HumanForceTakeover
  \/ ExpireLease
  \/ \E h \in Holders : ReleaseLock(h)
  \/ \E tok \in tokens : ForwardInput(tok)
  \/ EmitFrame
  \/ SwitchSession
  \/ \E g \in inflightFrames : DeliverFrame(g)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ sessionGen \in 1..MaxGen
  /\ lockFence \in 0..MaxGen
  /\ lockHolder \in Holders \cup {"none"}
  /\ activeHolders \subseteq Holders
  /\ leaseState \in {"free", "active", "expired", "revoked"}

SingleHolderMutex ==
  Cardinality(activeHolders) <= 1

StaleTokenRejected ==
  \A inp \in acceptedInputs : inp.valid

MonotonicHandoffFence ==
  \A rec \in handoffs : rec.newFence > rec.oldFence

SupersededFramesDropped ==
  \A rf \in renderedFrames : rf.frameGen = rf.curGen
====
