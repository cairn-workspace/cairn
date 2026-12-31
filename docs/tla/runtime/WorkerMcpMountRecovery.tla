---- MODULE WorkerMcpMountRecovery ----
EXTENDS Naturals

\* Models pre-prompt host-tools MCP handshake verification and fail-closed
\* recovery on session open / resume / cold fallback with bounded retry depth
\* (at most 2 total opens: 1 direct_resume + 1 cold_fallback, or 2 fresh opens).
\*
\* Mut selects "none" or a negative control:
\*   - "silentDrop": breaks NeverPromptsWithoutMcpHandshake by prompting even
\*     when the MCP server did not complete tools/list handshake.
\*   - "leakCrippledSession": breaks CrippledSessionsDisposed by omitting
\*     crippledDisposed increment when an open attempt fails MCP handshake.
\*   - "skipColdFallback": breaks ResumeMcpLossTriesColdFallbackBeforeFail by
\*     failing immediately after direct_resume misses readiness without trying
\*     a fresh cold_fallback open.

CONSTANT Mut

VARIABLES
  phase,
  openMode,
  attempts,
  mcpHandshakeOk,
  openCalls,
  crippledDisposed,
  startupReady,
  dispatchedBeforeReady

vars == <<
  phase,
  openMode,
  attempts,
  mcpHandshakeOk,
  openCalls,
  crippledDisposed,
  startupReady,
  dispatchedBeforeReady
>>

Phases == {"opening", "prompted", "failed"}
OpenModes == {"fresh", "direct_resume", "cold_fallback"}

ModeLimit(mode) == IF mode = "fresh" THEN 2 ELSE 1

TypeOK ==
  /\ phase \in Phases
  /\ openMode \in OpenModes
  /\ attempts \in 0..2
  /\ mcpHandshakeOk \in BOOLEAN
  /\ openCalls \in 0..2
  /\ crippledDisposed \in 0..2
  /\ startupReady \in BOOLEAN
  /\ dispatchedBeforeReady \in BOOLEAN

Init ==
  /\ phase = "opening"
  /\ openMode \in {"fresh", "direct_resume"}
  /\ attempts = 0
  /\ mcpHandshakeOk = FALSE
  /\ openCalls = 0
  /\ crippledDisposed = 0
  /\ startupReady = FALSE
  /\ dispatchedBeforeReady = FALSE

StartupConverge ==
  /\ ~startupReady
  /\ startupReady' = TRUE
  /\ UNCHANGED <<phase, openMode, attempts, mcpHandshakeOk, openCalls, crippledDisposed, dispatchedBeforeReady>>

OpenAttempt ==
  /\ phase = "opening"
  /\ (startupReady \/ Mut = "unreadyMcpDispatch")
  /\ attempts < ModeLimit(openMode)
  /\ openCalls < 2
  /\ startupReady' = startupReady
  /\ dispatchedBeforeReady' = (dispatchedBeforeReady \/ ~startupReady)
  /\ \E hit \in BOOLEAN :
       IF hit THEN
         /\ phase' = "prompted"
         /\ openMode' = openMode
         /\ attempts' = attempts + 1
         /\ mcpHandshakeOk' = TRUE
         /\ openCalls' = openCalls + 1
         /\ crippledDisposed' = crippledDisposed
       ELSE IF Mut = "silentDrop" THEN
         /\ phase' = "prompted"
         /\ openMode' = openMode
         /\ attempts' = attempts + 1
         /\ mcpHandshakeOk' = FALSE
         /\ openCalls' = openCalls + 1
         /\ crippledDisposed' = crippledDisposed
       ELSE
         /\ openCalls' = openCalls + 1
         /\ crippledDisposed' = IF Mut = "leakCrippledSession" THEN crippledDisposed ELSE crippledDisposed + 1
         /\ mcpHandshakeOk' = FALSE
         /\ IF attempts + 1 < ModeLimit(openMode) THEN
              /\ phase' = "opening"
              /\ openMode' = openMode
              /\ attempts' = attempts + 1
            ELSE IF openMode = "direct_resume" THEN
              IF Mut = "skipColdFallback" THEN
                /\ phase' = "failed"
                /\ openMode' = "direct_resume"
                /\ attempts' = attempts + 1
              ELSE
                /\ phase' = "opening"
                /\ openMode' = "cold_fallback"
                /\ attempts' = 0
            ELSE
              /\ phase' = "failed"
              /\ openMode' = openMode
              /\ attempts' = attempts + 1

Next ==
  \/ StartupConverge
  \/ OpenAttempt
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

NeverPromptsWithoutMcpHandshake ==
  phase = "prompted" => mcpHandshakeOk = TRUE

CrippledSessionsDisposed ==
  crippledDisposed = IF mcpHandshakeOk THEN openCalls - 1 ELSE openCalls

NeverDispatchBeforeMcpReady ==
  ~dispatchedBeforeReady

ResumeMcpLossTriesColdFallbackBeforeFail ==
  phase = "failed" =>
    /\ openMode # "direct_resume"
    /\ openCalls = 2

====
