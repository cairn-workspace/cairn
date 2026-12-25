---- MODULE AccountImportPresence ----
\* Formal race model for host-login import vs concurrent fast probe and
\* flushPresence() before emitting login.state = "completed" (PR #7068):
\*   apps/daemon/src/runtime/oar/runner-accounts/host-login.ts
\*   apps/daemon/src/runtime/oar/runner-accounts/local-fast-probe.ts
\*   apps/daemon/src/machine-oar-runner/presence.ts
\*   apps/daemon/src/machine-oar-runner/stream-handlers.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "staleProbeResurrects"  FinishProbe uses its stale held snapshot instead of re-checking held
\*   "completedBeforeFlush"  EmitCompleted fires before updated presence finishes uploading

EXTENDS Integers

CONSTANTS Mut

VARIABLES
  held,
  detected,
  probeActive,
  probeSawHeld,
  presenceVersion,
  importVersion,
  dirty,
  sending,
  sendingVersion,
  sendingDetected,
  uploadedVersion,
  uploadedDetected,
  completedEmitted,
  clientSawStaleDetected

vars == <<held, detected, probeActive, probeSawHeld, presenceVersion, importVersion,
          dirty, sending, sendingVersion, sendingDetected, uploadedVersion,
          uploadedDetected, completedEmitted, clientSawStaleDetected>>

Init ==
  /\ held = FALSE
  /\ detected = TRUE
  /\ probeActive = FALSE
  /\ probeSawHeld = FALSE
  /\ presenceVersion = 0
  /\ importVersion = 0
  /\ dirty = FALSE
  /\ sending = FALSE
  /\ sendingVersion = 0
  /\ sendingDetected = TRUE
  /\ uploadedVersion = 0
  /\ uploadedDetected = TRUE
  /\ completedEmitted = FALSE
  /\ clientSawStaleDetected = FALSE

StartProbe ==
  /\ ~probeActive
  /\ probeActive' = TRUE
  /\ probeSawHeld' = held
  /\ UNCHANGED <<held, detected, presenceVersion, importVersion, dirty, sending,
                 sendingVersion, sendingDetected, uploadedVersion, uploadedDetected,
                 completedEmitted, clientSawStaleDetected>>

FinishProbe ==
  /\ probeActive
  /\ probeActive' = FALSE
  /\ detected' = (IF Mut = "staleProbeResurrects" THEN ~probeSawHeld ELSE ~held)
  /\ dirty' = (dirty \/ (detected # (IF Mut = "staleProbeResurrects" THEN ~probeSawHeld ELSE ~held)))
  /\ UNCHANGED <<held, probeSawHeld, presenceVersion, importVersion, sending,
                 sendingVersion, sendingDetected, uploadedVersion, uploadedDetected,
                 completedEmitted, clientSawStaleDetected>>

ImportHostLogin ==
  /\ ~held
  /\ presenceVersion < 2
  /\ held' = TRUE
  /\ detected' = FALSE
  /\ presenceVersion' = presenceVersion + 1
  /\ importVersion' = presenceVersion + 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<probeActive, probeSawHeld, sending, sendingVersion, sendingDetected,
                 uploadedVersion, uploadedDetected, completedEmitted, clientSawStaleDetected>>

StartPresenceSend ==
  /\ dirty
  /\ ~sending
  /\ sending' = TRUE
  /\ dirty' = FALSE
  /\ sendingVersion' = presenceVersion
  /\ sendingDetected' = detected
  /\ UNCHANGED <<held, detected, probeActive, probeSawHeld, presenceVersion, importVersion,
                 uploadedVersion, uploadedDetected, completedEmitted, clientSawStaleDetected>>

FinishPresenceSend ==
  /\ sending
  /\ uploadedVersion' = sendingVersion
  /\ uploadedDetected' = sendingDetected
  /\ IF dirty
       THEN /\ sending' = TRUE
            /\ dirty' = FALSE
            /\ sendingVersion' = presenceVersion
            /\ sendingDetected' = detected
       ELSE /\ sending' = FALSE
            /\ UNCHANGED <<dirty, sendingVersion, sendingDetected>>
  /\ UNCHANGED <<held, detected, probeActive, probeSawHeld, presenceVersion, importVersion,
                 completedEmitted, clientSawStaleDetected>>

EmitCompleted ==
  /\ held
  /\ ~completedEmitted
  /\ (Mut = "completedBeforeFlush" \/ (uploadedVersion >= importVersion /\ ~sending))
  /\ completedEmitted' = TRUE
  /\ UNCHANGED <<held, detected, probeActive, probeSawHeld, presenceVersion, importVersion,
                 dirty, sending, sendingVersion, sendingDetected, uploadedVersion,
                 uploadedDetected, clientSawStaleDetected>>

ClientRefreshOnCompleted ==
  /\ completedEmitted
  /\ ~clientSawStaleDetected
  /\ clientSawStaleDetected' = uploadedDetected
  /\ UNCHANGED <<held, detected, probeActive, probeSawHeld, presenceVersion, importVersion,
                 dirty, sending, sendingVersion, sendingDetected, uploadedVersion,
                 uploadedDetected, completedEmitted>>

Next ==
  \/ StartProbe
  \/ FinishProbe
  \/ ImportHostLogin
  \/ StartPresenceSend
  \/ FinishPresenceSend
  \/ EmitCompleted
  \/ ClientRefreshOnCompleted

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ held \in BOOLEAN
  /\ detected \in BOOLEAN
  /\ probeActive \in BOOLEAN
  /\ probeSawHeld \in BOOLEAN
  /\ presenceVersion \in 0..2
  /\ importVersion \in 0..2
  /\ dirty \in BOOLEAN
  /\ sending \in BOOLEAN
  /\ sendingVersion \in 0..2
  /\ sendingDetected \in BOOLEAN
  /\ uploadedVersion \in 0..2
  /\ uploadedDetected \in BOOLEAN
  /\ completedEmitted \in BOOLEAN
  /\ clientSawStaleDetected \in BOOLEAN

NoResurrectedDetectedAfterImport ==
  held => ~detected

CompletedImpliesCleanPresenceUploaded ==
  completedEmitted => (uploadedVersion >= importVersion /\ ~uploadedDetected /\ ~clientSawStaleDetected)
====
