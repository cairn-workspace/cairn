---- MODULE WorkerMcpMountRecovery ----
EXTENDS Naturals

\* Models pre-prompt host-tools MCP handshake verification and fail-closed
\* recovery on session open / resume / cold fallback.
\*
\* Mut selects "none" or a negative control:
\*   - "silentDrop": breaks NeverPromptsWithoutMcpHandshake by prompting even
\*     when the MCP server did not complete tools/list handshake.
\*   - "leakCrippledSession": breaks CrippledSessionsDisposed by omitting
\*     crippledDisposed increment when an open attempt fails MCP handshake.
\*   - "skipColdFallback": breaks ResumeMcpLossTriesColdFallbackBeforeFail by
\*     failing immediately after direct_resume exhausts retries without trying
\*     a fresh cold_fallback open.

CONSTANT Mut

VARIABLES
  phase,
  openMode,
  attempts,
  mcpHandshakeOk,
  openCalls,
  crippledDisposed

vars == <<
  phase,
  openMode,
  attempts,
  mcpHandshakeOk,
  openCalls,
  crippledDisposed
>>

Phases == {"opening", "prompted", "failed"}
OpenModes == {"fresh", "direct_resume", "cold_fallback"}

TypeOK ==
  /\ phase \in Phases
  /\ openMode \in OpenModes
  /\ attempts \in 0..2
  /\ mcpHandshakeOk \in BOOLEAN
  /\ openCalls \in 0..4
  /\ crippledDisposed \in 0..4

Init ==
  /\ phase = "opening"
  /\ openMode \in {"fresh", "direct_resume"}
  /\ attempts = 0
  /\ mcpHandshakeOk = FALSE
  /\ openCalls = 0
  /\ crippledDisposed = 0

OpenAttempt ==
  /\ phase = "opening"
  /\ attempts < 2
  /\ openCalls < 4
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
         /\ IF attempts + 1 < 2 THEN
              /\ phase' = "opening"
              /\ openMode' = openMode
              /\ attempts' = attempts + 1
            ELSE IF openMode = "direct_resume" THEN
              IF Mut = "skipColdFallback" THEN
                /\ phase' = "failed"
                /\ openMode' = "direct_resume"
                /\ attempts' = 2
              ELSE
                /\ phase' = "opening"
                /\ openMode' = "cold_fallback"
                /\ attempts' = 0
            ELSE
              /\ phase' = "failed"
              /\ openMode' = openMode
              /\ attempts' = 2

Next ==
  \/ OpenAttempt
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

NeverPromptsWithoutMcpHandshake ==
  phase = "prompted" => mcpHandshakeOk = TRUE

CrippledSessionsDisposed ==
  crippledDisposed = IF mcpHandshakeOk THEN openCalls - 1 ELSE openCalls

ResumeMcpLossTriesColdFallbackBeforeFail ==
  phase = "failed" =>
    /\ openMode # "direct_resume"
    /\ (openMode = "cold_fallback" => openCalls = 4)
    /\ (openMode = "fresh" => openCalls = 2)

====
