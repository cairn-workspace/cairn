---- MODULE ManualShellPtyLifecycle ----
EXTENDS Integers

VARIABLES
  tokenState,      \* "none" | "valid" | "used" | "expired"
  wsState,         \* "closed" | "connected"
  ptyState,        \* "absent" | "attached" | "warm_idle"
  shellGeneration, \* 0..3 (increments only on new PTY spawn)
  treeAlive,       \* BOOLEAN (OS process tree alive)
  idleTimerActive  \* BOOLEAN

vars == <<tokenState, wsState, ptyState, shellGeneration, treeAlive, idleTimerActive>>

TypeOK ==
  /\ tokenState \in {"none", "valid", "used", "expired"}
  /\ wsState \in {"closed", "connected"}
  /\ ptyState \in {"absent", "attached", "warm_idle"}
  /\ shellGeneration \in 0..3
  /\ treeAlive \in BOOLEAN
  /\ idleTimerActive \in BOOLEAN

Init ==
  /\ tokenState = "none"
  /\ wsState = "closed"
  /\ ptyState = "absent"
  /\ shellGeneration = 0
  /\ treeAlive = FALSE
  /\ idleTimerActive = FALSE

MintToken ==
  /\ wsState = "closed"
  /\ tokenState' = "valid"
  /\ UNCHANGED <<wsState, ptyState, shellGeneration, treeAlive, idleTimerActive>>

ExpireToken ==
  /\ tokenState = "valid"
  /\ tokenState' = "expired"
  /\ UNCHANGED <<wsState, ptyState, shellGeneration, treeAlive, idleTimerActive>>

\* First attach spawns PTY process tree (generation + 1)
ConnectSpawn ==
  /\ tokenState = "valid"
  /\ wsState = "closed"
  /\ ptyState = "absent"
  /\ shellGeneration < 3
  /\ tokenState' = "used"
  /\ wsState' = "connected"
  /\ ptyState' = "attached"
  /\ shellGeneration' = shellGeneration + 1
  /\ treeAlive' = TRUE
  /\ idleTimerActive' = FALSE

\* Reconnect within warm-idle window reuses running PTY without respawn (generation unchanged)
ConnectReattach ==
  /\ tokenState = "valid"
  /\ wsState = "closed"
  /\ ptyState = "warm_idle"
  /\ treeAlive = TRUE
  /\ tokenState' = "used"
  /\ wsState' = "connected"
  /\ ptyState' = "attached"
  /\ idleTimerActive' = FALSE
  /\ UNCHANGED <<shellGeneration, treeAlive>>

\* Disconnect without explicit close enters warm_idle with timer active
ViewerDetachWarmIdle ==
  /\ wsState = "connected"
  /\ ptyState = "attached"
  /\ wsState' = "closed"
  /\ ptyState' = "warm_idle"
  /\ idleTimerActive' = TRUE
  /\ UNCHANGED <<tokenState, shellGeneration, treeAlive>>

\* Explicit close kills entire process tree immediately
ExplicitClose ==
  /\ wsState = "connected"
  /\ ptyState = "attached"
  /\ wsState' = "closed"
  /\ ptyState' = "absent"
  /\ treeAlive' = FALSE
  /\ idleTimerActive' = FALSE
  /\ UNCHANGED <<tokenState, shellGeneration>>

\* Warm-idle expiry kills entire process tree -> 0 orphan processes
WarmIdleExpire ==
  /\ ptyState = "warm_idle"
  /\ idleTimerActive = TRUE
  /\ ptyState' = "absent"
  /\ treeAlive' = FALSE
  /\ idleTimerActive' = FALSE
  /\ UNCHANGED <<tokenState, wsState, shellGeneration>>

\* Shell exits naturally while attached or warm-idle
NaturalShellExit ==
  /\ ptyState \in {"attached", "warm_idle"}
  /\ wsState' = "closed"
  /\ ptyState' = "absent"
  /\ treeAlive' = FALSE
  /\ idleTimerActive' = FALSE
  /\ UNCHANGED <<tokenState, shellGeneration>>

Next ==
  \/ MintToken
  \/ ExpireToken
  \/ ConnectSpawn
  \/ ConnectReattach
  \/ ViewerDetachWarmIdle
  \/ ExplicitClose
  \/ WarmIdleExpire
  \/ NaturalShellExit

\* Safety Invariant 1: Zero orphan process trees whenever PTY session is absent
ZeroOrphanProcesses ==
  (ptyState = "absent") <=> (treeAlive = FALSE)

\* Safety Invariant 2: Warm-idle PTY always has an active expiry timer so it cannot leak forever
WarmIdleBoundedByTimer ==
  (ptyState = "warm_idle") <=> (idleTimerActive = TRUE)

\* Safety Invariant 3: Connected WebSocket implies an attached live PTY
ConnectedWsImpliesLivePty ==
  (wsState = "connected") => (ptyState = "attached" /\ treeAlive = TRUE /\ idleTimerActive = FALSE)


ExplicitCloseMutOrphan ==
  /\ wsState = "connected" /\ ptyState = "attached"
  /\ wsState' = "closed" /\ ptyState' = "absent" /\ idleTimerActive' = FALSE
  /\ UNCHANGED <<tokenState, shellGeneration, treeAlive>>

ViewerDetachMutUnbounded ==
  /\ wsState = "connected" /\ ptyState = "attached"
  /\ wsState' = "closed" /\ ptyState' = "warm_idle"
  /\ UNCHANGED <<tokenState, shellGeneration, treeAlive, idleTimerActive>>

NextMutOrphanOnClose == MintToken \/ ExpireToken \/ ConnectSpawn \/ ConnectReattach \/ ViewerDetachWarmIdle \/ ExplicitCloseMutOrphan \/ WarmIdleExpire \/ NaturalShellExit
NaturalShellExitMutKeepWs ==
  /\ ptyState \in {"attached", "warm_idle"}
  /\ ptyState' = "absent" /\ treeAlive' = FALSE /\ idleTimerActive' = FALSE
  /\ UNCHANGED <<tokenState, wsState, shellGeneration>>

NextMutUnboundedWarmIdle == MintToken \/ ExpireToken \/ ConnectSpawn \/ ConnectReattach \/ ViewerDetachMutUnbounded \/ ExplicitClose \/ WarmIdleExpire \/ NaturalShellExit
NextMutKeepWsOnExit == MintToken \/ ExpireToken \/ ConnectSpawn \/ ConnectReattach \/ ViewerDetachWarmIdle \/ ExplicitClose \/ WarmIdleExpire \/ NaturalShellExitMutKeepWs

====
