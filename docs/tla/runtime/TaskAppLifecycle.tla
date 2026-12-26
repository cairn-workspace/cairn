-------------------------- MODULE TaskAppLifecycle --------------------------
\* The web app a task made, between the server record and the runner that owns
\* the process. `gen` stands for `startedAt`. Fixing starts the app again from
\* `failed` and is covered by UserStart. A stop that reaches the runner while a
\* start still waits for the previous process to end finds nothing to stop.
\*
\* Mut values, each breaking one invariant:
\*   "ignoreLiveAfterStop"  a live app that should not run is left alone          -> Settled
\*   "ignoreLostStart"      a full report of an earlier start is skipped         -> Settled
\*   "acceptOldReport"      reports of an earlier start are applied              -> OwnStart
\*   "stopOldReport"        every live report of an earlier start is answered by stop -> NoUnaskedStop
EXTENDS Naturals, Sequences

CONSTANTS MaxGen, MaxDrops, Mut

VARIABLES srv, gen, by, run, rgen, pend, down, up, online, drops, killed

vars == <<srv, gen, by, run, rgen, pend, down, up, online, drops, killed>>

Live(s) == s \in {"starting", "running"}
Report(g, s, full) == [g |-> g, s |-> s, full |-> full]
Tell(g, s) == up' = IF online THEN Append(up, Report(g, s, FALSE)) ELSE up
Send(m) == down' = IF online THEN Append(down, m) ELSE down

Init ==
  /\ srv = "ready" /\ gen = 0 /\ by = 0
  /\ run = "none" /\ rgen = 0 /\ pend = 0
  /\ down = <<>> /\ up = <<>>
  /\ online = TRUE /\ drops = 0 /\ killed = FALSE

UserStart ==
  /\ online /\ ~Live(srv) /\ gen < MaxGen
  /\ srv' = "starting" /\ gen' = gen + 1 /\ by' = 0
  /\ Send([type |-> "start", g |-> gen + 1])
  /\ UNCHANGED <<run, rgen, pend, up, online, drops, killed>>

UserStop ==
  /\ Live(srv)
  /\ srv' = "stopped" /\ by' = 0
  /\ Send([type |-> "stop", g |-> 0])
  /\ UNCHANGED <<gen, run, rgen, pend, up, online, drops, killed>>

RunnerReceives ==
  /\ down # <<>>
  /\ down' = Tail(down)
  /\ IF Head(down).type = "start"
     THEN /\ pend' = Head(down).g
          /\ run' = "none"
          /\ UNCHANGED <<up, killed>>
     ELSE IF pend = 0 /\ Live(run)
          THEN /\ run' = "stopped"
               /\ killed' = (killed \/ (Live(srv) /\ rgen = gen))
               /\ Tell(rgen, "stopped")
               /\ UNCHANGED pend
          ELSE UNCHANGED <<run, pend, up, killed>>
  /\ UNCHANGED <<srv, gen, by, rgen, online, drops>>

RunnerBegins ==
  /\ pend # 0
  /\ run' = "starting" /\ rgen' = pend /\ pend' = 0
  /\ Tell(pend, "starting")
  /\ UNCHANGED <<srv, gen, by, down, online, drops, killed>>

RunnerMoves ==
  /\ pend = 0
  /\ \E s \in {"running", "failed", "stopped"}:
       /\ \/ run = "starting"
          \/ run = "running" /\ s # "running"
       /\ run' = s
       /\ Tell(rgen, s)
  /\ UNCHANGED <<srv, gen, by, rgen, pend, down, online, drops, killed>>

Disconnect ==
  /\ online /\ drops < MaxDrops
  /\ online' = FALSE /\ drops' = drops + 1
  /\ down' = <<>> /\ up' = <<>>
  /\ UNCHANGED <<srv, gen, by, run, rgen, pend, killed>>

Reconnect ==
  /\ ~online
  /\ online' = TRUE
  /\ up' = <<Report(rgen, run, TRUE)>>
  /\ UNCHANGED <<srv, gen, by, run, rgen, pend, down, drops, killed>>

ServerReceives ==
  /\ up # <<>>
  /\ up' = Tail(up)
  /\ LET r == Head(up)
         current == r.s # "none" /\ (r.g = gen \/ Mut = "acceptOldReport")
         stays == ~current \/ (srv = "stopped" /\ Live(r.s))
         lost == ~current /\ r.full /\ Live(srv) /\ Mut # "ignoreLostStart"
         next == IF ~stays THEN r.s ELSE IF lost THEN "stopped" ELSE srv
         unwanted == stays /\ Live(r.s) /\ (~Live(next) \/ Mut = "stopOldReport")
     IN /\ srv' = next
        /\ by' = IF ~stays THEN r.g ELSE IF lost THEN 0 ELSE by
        /\ IF unwanted /\ Mut # "ignoreLiveAfterStop"
           THEN Send([type |-> "stop", g |-> 0])
           ELSE UNCHANGED down
  /\ UNCHANGED <<gen, run, rgen, pend, online, drops, killed>>

Next ==
  \/ UserStart \/ UserStop \/ RunnerReceives \/ RunnerBegins \/ RunnerMoves
  \/ Disconnect \/ Reconnect \/ ServerReceives

Spec == Init /\ [][Next]_vars

\* Once every message has arrived, the card says what the process does.
Settled ==
  (online /\ down = <<>> /\ up = <<>> /\ pend = 0) =>
    /\ Live(srv) = Live(run)
    /\ Live(srv) => (srv = run /\ rgen = gen)

OwnStart == by \in {0, gen}

NoUnaskedStop == ~killed
=============================================================================
