------------------------ MODULE CoordinatorSignInWait ------------------------
(***************************************************************************)
(* An owner message to a Coordinator whose model's runtime is not         *)
(* installed or signed out on the Coordinator host waits (parks), the      *)
(* thread shows the fix, and the message sends itself once the block is   *)
(* gone. One thread, owner messages Msgs, two models: "doubao" (blocked   *)
(* while its CLI is missing or signed out) and "other" (always runnable).  *)
(*                                                                         *)
(* Actions -> code (apps/server unless noted)                              *)
(*   Send          sendChiefMessage (coordinator/service.ts)               *)
(*   Claim         claimHead (coordinator/index.ts): settleRuntimeBlocked  *)
(*                 parks a blocked head (coordinatorRuntimeBlock,          *)
(*                 installMissingCoordinatorRuntime), requeueParkedTurns-  *)
(*                 Ahead folds parked turns before a newer head, else      *)
(*                 claimPendingChiefStep on the current route              *)
(*   Finish        runStep settleCoordinatorTurn (coordinator/index.ts);   *)
(*                 the run itself sees the host's real state (the ACP      *)
(*                 install probe re-probes a cached unavailable agent,     *)
(*                 acp/oar-client.ts); a failed run re-reads               *)
(*                 coordinatorRuntimeBlock from the host's last report     *)
(*   Sweep         sweepCoordinatorQuotaRetries (coordinator-quota-        *)
(*                 resume.ts) -> retryFailedChiefTurns (retry.ts), one     *)
(*                 transaction guarded by activeRun; called by the         *)
(*                 scheduler tick, POST /api/machine/presence and          *)
(*                 ServerAccountsManager.onAccountsChanged                 *)
(*   Park          the same sweep: parkOnBlock writes the thread's         *)
(*                 runtime-block outage onto the latest blockless failure  *)
(*   Report        POST /api/machine/presence: markPresence stores the     *)
(*                 host's account slots, then the sweep runs in the same   *)
(*                 handler (Report parks atomically)                       *)
(*   Retry         web retry on a stored failure -> retryFailedChiefTurns  *)
(*   SwitchModel   setThreadModel (conversations/conversation-model.ts)    *)
(*   SignInStart   web RuntimeFixButton -> openAccountDialog login         *)
(*   SignInOk/Fail/Cancel  runner account_login completed/failed/          *)
(*                 cancelled; presence refreshes accounts                  *)
(*   SignOut       vendor signed out on the host; the host reports it      *)
(*                 with a later presence (Report)                          *)
(*   InstallStart  pushRuntimeUpdate -> daemon onRuntimeUpdate ->          *)
(*                 installManagedRuntime('doubao') (packages/oar-runtime)  *)
(*   InstallOk/Fail  install outcome reported by presence inventory;       *)
(*                   after an install the daemon re-probes accounts        *)
(*                   (machine-oar-runner.ts markDirty), so the same        *)
(*                   presence carries the sign-in slot                     *)
(*   Restart       server restart: durable rows stay, login sessions drop  *)
(*   Card          web chief-conversation dock: TurnFailureCard for        *)
(*                 chief.outage runtime-block, else the stored error;      *)
(*                 markPresence publishes chief.updated when the host's    *)
(*                 readiness changes, so open pages refetch the outage     *)
(*                                                                         *)
(* Mut selects the implementation ("none") or a negative control:          *)
(*   "main"            origin/main: no block classification at all         *)
(*   "noFold"          a newer message runs ahead of parked ones           *)
(*   "staleModel"      a rerun keeps the model it parked with              *)
(*   "splitSweep"      tick and presence nudge requeue non-atomically      *)
(*   "dismissible"     the guide card can be dismissed                     *)
(*   "cancelDropsPark" a failed/cancelled sign-in ends the wait            *)
(*   "memoryPark"      the wait lives in memory and dies on restart        *)
(*   "noRecheck"       only the sweep checks the block; claim and failed   *)
(*                     run do not                                          *)
(*   "noPark"          a failure the host had not reported yet keeps no    *)
(*                     block after the report, so sign-in never sends it   *)
(*   "negativeCache"   a run keeps the unavailable probe it cached, so the *)
(*                     rerun after sign-in fails although the host is ready*)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Msgs, Mut

Models == {"doubao", "other"}
Fixes == {"sign-in", "install"}
None == "none"

VARIABLES
  st,          \* unsent | pending | running | parked | failed | answered | dead
               \* (failed: a stored error without a block; parked: with one)
  seq,         \* send order (0 = unsent); a requeue keeps the original order
  copies,      \* pending instances of a message (a duplicate requeue makes 2)
  answers,     \* replies the owner received for a message
  runWith,     \* model a running message was claimed with
  parkedWith,  \* model current when the message parked
  errBlock,    \* block stored on the parked turn's chief-err row
  model,       \* the thread's Coordinator model (owner's pick)
  installed,   \* Doubao CLI installed on the Coordinator host
  signedIn,    \* Doubao signed in on the Coordinator host
  reported,    \* signed in, as the host's last presence reported it
  cachedOut,   \* negativeCache only: the run's probe cached "unavailable"
  wrongFail,   \* history: a run failed while the host was ready
  installing,  \* an install request is in flight on the runner
  login,       \* the owner's login dialog: idle | open
  dismissed,   \* the owner dismissed the card
  snapshot,    \* splitSweep only: parked set read by the second sweeper
  staleSend,   \* history: a claim used a model the owner had replaced
  last,        \* history: last action name
  nextSeq

vars == <<st, seq, copies, answers, runWith, parkedWith, errBlock, model, installed,
          signedIn, reported, cachedOut, wrongFail, installing, login, dismissed, snapshot,
          staleSend, last, nextSeq>>

\* coordinatorRuntimeBlock: the block the server reads from the host's report
BlockWith(m, rep) ==
  IF m = "other" THEN None
  ELSE IF ~installed THEN "not_installed"
  ELSE IF ~rep THEN "signed_out"
  ELSE None
Block(m) == BlockWith(m, reported)

\* the run itself: the host's real state
RunReady(m) == m = "other" \/ (installed /\ signedIn /\ ~(Mut = "negativeCache" /\ cachedOut))

LiveBlock == Block(model)
FixFor(b) == IF b = "signed_out" THEN "sign-in" ELSE "install"

Pending == {m \in Msgs : st[m] = "pending"}
Running == {m \in Msgs : st[m] = "running"}
Parked == {m \in Msgs : st[m] = "parked"}
Waiting == {m \in Msgs : st[m] \in {"parked", "failed"}}
Busy == Pending # {} \/ Running # {}

\* failedTurnsSinceLastRun: failed turns (with a block or not) newer than every message that ran
RetrySet == {m \in Waiting : \A n \in Msgs : st[n] \in {"answered", "running"} => seq[n] < seq[m]}
Sent == {x \in Msgs : seq[x] > 0}
Newest == CHOOSE m \in Sent : \A n \in Msgs : seq[n] <= seq[m]
NewestParked == Sent # {} /\ st[Newest] = "parked"
NewestFailed == Sent # {} /\ st[Newest] = "failed"
Head == CHOOSE m \in Pending : \A n \in Pending : seq[m] <= seq[n]

TypeOK ==
  /\ st \in [Msgs -> {"unsent", "pending", "running", "parked", "failed", "answered", "dead"}]
  /\ copies \in [Msgs -> 0..2]
  /\ answers \in [Msgs -> 0..3]
  /\ model \in Models
  /\ login \in {"idle", "open"}

Init ==
  /\ st = [m \in Msgs |-> "unsent"]
  /\ seq = [m \in Msgs |-> 0]
  /\ copies = [m \in Msgs |-> 0]
  /\ answers = [m \in Msgs |-> 0]
  /\ runWith = [m \in Msgs |-> None]
  /\ parkedWith = [m \in Msgs |-> None]
  /\ errBlock = [m \in Msgs |-> None]
  /\ model = "doubao"
  /\ installed \in BOOLEAN
  /\ signedIn \in BOOLEAN
  /\ reported = signedIn
  /\ cachedOut = FALSE
  /\ wrongFail = FALSE
  /\ installing = FALSE
  /\ login = "idle"
  /\ dismissed = FALSE
  /\ snapshot = {}
  /\ staleSend = FALSE
  /\ last = "Init"
  /\ nextSeq = 1

\* variables no action of the owner or the host report touches
Hist == <<cachedOut, wrongFail>>

Send(m) ==
  /\ st[m] = "unsent"
  /\ st' = [st EXCEPT ![m] = "pending"]
  /\ seq' = [seq EXCEPT ![m] = nextSeq]
  /\ copies' = [copies EXCEPT ![m] = 1]
  /\ nextSeq' = nextSeq + 1
  /\ dismissed' = FALSE
  /\ last' = "Send"
  /\ UNCHANGED <<answers, runWith, parkedWith, errBlock, model, installed, signedIn, reported,
                 Hist, installing, login, snapshot, staleSend>>

ClaimModel(m) == IF Mut = "staleModel" /\ parkedWith[m] # None THEN parkedWith[m] ELSE model

Claim ==
  /\ Pending # {}
  /\ Running = {}
  /\ LET h == Head IN
     IF Mut \notin {"main", "noRecheck"} /\ LiveBlock # None THEN
       \* settleRuntimeBlocked: park the head with the live block, request the install
       /\ st' = [st EXCEPT ![h] = IF copies[h] > 1 THEN "pending" ELSE "parked"]
       /\ copies' = [copies EXCEPT ![h] = copies[h] - 1]
       /\ parkedWith' = [parkedWith EXCEPT ![h] = model]
       /\ errBlock' = [errBlock EXCEPT ![h] = LiveBlock]
       /\ installing' = (installing \/ LiveBlock = "not_installed")
       /\ last' = "ClaimParks"
       /\ UNCHANGED <<seq, answers, runWith, staleSend>>
     ELSE IF Mut # "noFold" /\ {x \in RetrySet \cap Parked : seq[x] < seq[h]} # {} THEN
       \* requeueParkedTurnsAhead: turns parked with a block go back ahead of the newer head
       LET fold == {x \in RetrySet \cap Parked : seq[x] < seq[h]} IN
       /\ st' = [x \in Msgs |-> IF x \in fold THEN "pending" ELSE st[x]]
       /\ copies' = [x \in Msgs |-> IF x \in fold THEN copies[x] + 1 ELSE copies[x]]
       /\ last' = "ClaimFolds"
       /\ UNCHANGED <<seq, answers, runWith, parkedWith, errBlock, installing, staleSend>>
     ELSE
       /\ st' = [st EXCEPT ![h] = "running"]
       /\ copies' = [copies EXCEPT ![h] = copies[h] - 1]
       /\ runWith' = [runWith EXCEPT ![h] = ClaimModel(h)]
       /\ staleSend' = (staleSend \/ ClaimModel(h) # model)
       /\ last' = "ClaimRuns"
       /\ UNCHANGED <<seq, answers, parkedWith, errBlock, installing>>
  /\ UNCHANGED <<model, installed, signedIn, reported, Hist, login, dismissed, snapshot, nextSeq>>

Finish ==
  \E m \in Running :
    /\ IF RunReady(runWith[m]) THEN
         /\ st' = [st EXCEPT ![m] = IF copies[m] > 0 THEN "pending" ELSE "answered"]
         /\ answers' = [answers EXCEPT ![m] = answers[m] + 1]
         /\ last' = "FinishAnswers"
       ELSE IF Mut \in {"main", "noRecheck"} THEN
         \* the run fails as unknown: no block, nothing reruns it
         /\ st' = [st EXCEPT ![m] = "dead"]
         /\ answers' = answers
         /\ last' = "FinishDies"
       ELSE IF Block(runWith[m]) = None THEN
         \* the host has not reported what the run saw: an ordinary stored failure
         /\ st' = [st EXCEPT ![m] = IF copies[m] > 0 THEN "pending" ELSE "failed"]
         /\ answers' = answers
         /\ last' = "FinishFails"
       ELSE
         \* a failed run re-reads coordinatorRuntimeBlock and parks
         /\ st' = [st EXCEPT ![m] = IF copies[m] > 0 THEN "pending" ELSE "parked"]
         /\ answers' = answers
         /\ last' = "FinishParks"
    /\ parkedWith' = [parkedWith EXCEPT ![m] = runWith[m]]
    /\ errBlock' = [errBlock EXCEPT ![m] = Block(runWith[m])]
    /\ cachedOut' = (cachedOut \/ (Mut = "negativeCache" /\ ~RunReady(runWith[m])))
    /\ wrongFail' = (wrongFail \/ (~RunReady(runWith[m]) /\ installed /\ signedIn))
    /\ UNCHANGED <<seq, copies, runWith, model, installed, signedIn, reported, installing, login,
                   dismissed, snapshot, staleSend, nextSeq>>

\* the latest turn error carries a block and chiefOutageBeforeTurn no longer shows it
SweepGuard ==
  /\ Mut # "main"
  /\ ~Busy
  /\ NewestParked
  /\ (LiveBlock = None \/ LiveBlock # errBlock[Newest])

Requeue(set) ==
  /\ st' = [x \in Msgs |-> IF x \in set THEN "pending" ELSE st[x]]
  /\ copies' = [x \in Msgs |-> IF x \in set THEN copies[x] + 1 ELSE copies[x]]

Sweep ==
  /\ Mut # "splitSweep"
  /\ SweepGuard
  /\ RetrySet # {}
  /\ Requeue(RetrySet)
  /\ last' = "Sweep"
  /\ UNCHANGED <<seq, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, login, dismissed, snapshot, staleSend, nextSeq>>

\* parkOnBlock: the latest failure has no block and the thread now shows a runtime block
ParkGuard(b) ==
  /\ Mut \notin {"main", "noPark"}
  /\ ~Busy
  /\ NewestFailed
  /\ b # None

Park ==
  /\ ParkGuard(LiveBlock)
  /\ st' = [st EXCEPT ![Newest] = "parked"]
  /\ errBlock' = [errBlock EXCEPT ![Newest] = LiveBlock]
  /\ last' = "Park"
  /\ UNCHANGED <<seq, copies, answers, runWith, parkedWith, model, installed, signedIn, reported,
                 Hist, installing, login, dismissed, snapshot, staleSend, nextSeq>>

\* presence: the host reports its sign-in state; the same handler sweeps
Report ==
  /\ reported # signedIn
  /\ reported' = signedIn
  /\ LET b == BlockWith(model, signedIn) IN
       IF ParkGuard(b)
         THEN /\ st' = [st EXCEPT ![Newest] = "parked"]
              /\ errBlock' = [errBlock EXCEPT ![Newest] = b]
         ELSE UNCHANGED <<st, errBlock>>
  /\ last' = "Report"
  /\ UNCHANGED <<seq, copies, answers, runWith, parkedWith, model, installed, signedIn, Hist,
                 installing, login, dismissed, snapshot, staleSend, nextSeq>>

\* splitSweep: the presence nudge reads the parked set, the tick requeues, then the nudge
\* writes its stale read too (no single transaction, no activeRun guard)
SweepRead ==
  /\ Mut = "splitSweep"
  /\ SweepGuard
  /\ snapshot = {}
  /\ RetrySet # {}
  /\ snapshot' = RetrySet
  /\ Requeue(RetrySet)
  /\ last' = "SweepRead"
  /\ UNCHANGED <<seq, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, login, dismissed, staleSend, nextSeq>>

SweepWriteStale ==
  /\ Mut = "splitSweep"
  /\ snapshot # {}
  /\ st' = [x \in Msgs |-> IF x \in snapshot /\ st[x] \in {"parked", "answered"}
                             THEN "pending" ELSE st[x]]
  /\ copies' = [x \in Msgs |-> IF x \in snapshot THEN copies[x] + 1 ELSE copies[x]]
  /\ snapshot' = {}
  /\ last' = "SweepWriteStale"
  /\ UNCHANGED <<seq, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, login, dismissed, staleSend, nextSeq>>

SwitchModel(x) ==
  /\ x # model
  /\ model' = x
  /\ last' = "SwitchModel"
  /\ installing' = (installing \/ (Mut # "main" /\ Block(x) = "not_installed"))
  /\ UNCHANGED <<st, seq, copies, answers, runWith, parkedWith, errBlock, installed, signedIn,
                 reported, Hist, login, dismissed, snapshot, staleSend, nextSeq>>

ShownFix == IF LiveBlock # None THEN FixFor(LiveBlock)
            ELSE IF ~Busy /\ NewestParked THEN FixFor(errBlock[Newest])
            ELSE IF ~Busy /\ NewestFailed THEN "retry"
            ELSE None

Card ==
  IF Mut = "main" THEN
    (IF ~Busy /\ \E m \in Msgs : st[m] = "dead" THEN "retry" ELSE None)
  ELSE IF dismissed THEN None
  ELSE ShownFix

Retry ==
  /\ Mut # "main"
  /\ Card = "retry"
  /\ RetrySet # {}
  /\ Requeue(RetrySet)
  /\ last' = "Retry"
  /\ UNCHANGED <<seq, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, login, dismissed, snapshot, staleSend, nextSeq>>

SignInStart ==
  /\ Card = "sign-in"
  /\ login = "idle"
  /\ login' = "open"
  /\ last' = "SignInStart"
  /\ UNCHANGED <<st, seq, copies, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, dismissed, snapshot, staleSend, nextSeq>>

\* the runner reports the completed login with the presence that refreshes accounts
SignInOk ==
  /\ login = "open"
  /\ installed
  /\ signedIn' = TRUE
  /\ reported' = TRUE
  /\ login' = "idle"
  /\ last' = "SignInOk"
  /\ UNCHANGED <<st, seq, copies, answers, runWith, parkedWith, errBlock, model, installed, Hist,
                 installing, dismissed, snapshot, staleSend, nextSeq>>

SignInEnds(outcome) ==
  /\ login = "open"
  /\ login' = "idle"
  /\ last' = outcome
  /\ IF Mut = "cancelDropsPark"
       THEN st' = [m \in Msgs |-> IF st[m] = "parked" THEN "dead" ELSE st[m]]
       ELSE st' = st
  /\ UNCHANGED <<seq, copies, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, dismissed, snapshot, staleSend, nextSeq>>

SignOut ==
  /\ signedIn
  /\ signedIn' = FALSE
  /\ last' = "SignOut"
  /\ UNCHANGED <<st, seq, copies, answers, runWith, parkedWith, errBlock, model, installed,
                 reported, Hist, installing, login, dismissed, snapshot, staleSend, nextSeq>>

InstallStart ==
  /\ Card = "install"
  /\ ~installing
  /\ installing' = TRUE
  /\ last' = "InstallStart"
  /\ UNCHANGED <<st, seq, copies, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, login, dismissed, snapshot, staleSend, nextSeq>>

InstallEnds(ok) ==
  /\ installing
  /\ installing' = FALSE
  /\ installed' = (installed \/ ok)
  /\ last' = IF ok THEN "InstallOk" ELSE "InstallFail"
  /\ UNCHANGED <<st, seq, copies, answers, runWith, parkedWith, errBlock, model, signedIn, reported,
                 Hist, login, dismissed, snapshot, staleSend, nextSeq>>

Dismiss ==
  /\ Mut = "dismissible"
  /\ Card \in Fixes
  /\ dismissed' = TRUE
  /\ last' = "Dismiss"
  /\ UNCHANGED <<st, seq, copies, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, login, snapshot, staleSend, nextSeq>>

Restart ==
  /\ Running = {}
  /\ login' = "idle"
  /\ IF Mut = "memoryPark"
       THEN st' = [m \in Msgs |-> IF st[m] = "parked" THEN "dead" ELSE st[m]]
       ELSE st' = st
  /\ last' = "Restart"
  /\ UNCHANGED <<seq, copies, answers, runWith, parkedWith, errBlock, model, installed, signedIn,
                 reported, Hist, installing, dismissed, snapshot, staleSend, nextSeq>>

Next ==
  \/ \E m \in Msgs : Send(m)
  \/ Claim
  \/ Finish
  \/ Sweep
  \/ Park
  \/ Report
  \/ SweepRead
  \/ SweepWriteStale
  \/ \E x \in Models : SwitchModel(x)
  \/ Retry
  \/ SignInStart
  \/ SignInOk
  \/ SignInEnds("SignInFail")
  \/ SignInEnds("SignInCancel")
  \/ SignOut
  \/ InstallStart
  \/ InstallEnds(TRUE)
  \/ InstallEnds(FALSE)
  \/ Dismiss
  \/ Restart

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Invariants *)

\* Each owner message is answered at most once
AnsweredAtMostOnce == \A m \in Msgs : answers[m] <= 1

\* ... and never lost: no message dies, and every parked one stays in the rerun set
NeverLost ==
  /\ \A m \in Msgs : st[m] # "dead"
  /\ Parked \subseteq RetrySet

\* A parked message never runs with a model the owner has since replaced
NoStaleModel == ~staleSend

\* While a message waits, the thread shows the fix for the live block, or the
\* sweep is ready to send it (block gone): never a dead state
FixAlwaysShown ==
  (~Busy /\ Parked # {}) =>
    \/ (LiveBlock # None /\ Card = FixFor(LiveBlock))
    \/ (LiveBlock = None /\ SweepGuard)

\* A signed-out pick shows the sign-in guide before anything is sent
GuideAtPickTime == (~Busy /\ LiveBlock = "signed_out") => Card = "sign-in"

\* The card that says the message sends by itself (a fix while the newest message waits)
\* shows for a parked message, or while the sweep is ready to park it
PromiseKept == (~Busy /\ NewestFailed /\ Card \in Fixes) => ParkGuard(LiveBlock)

\* A run fails only on what the host really lacks, never on a stale probe
NoFalseFailure == ~wrongFail

\* A failed or cancelled sign-in keeps every waiting message waiting, action offered
FailedSignInKeepsWaiting ==
  last \in {"SignInFail", "SignInCancel"} =>
    /\ \A m \in Msgs : st[m] # "dead"
    /\ (Parked # {} /\ LiveBlock = "signed_out") => Card = "sign-in"

=============================================================================
