---- MODULE PassiveQuotaRefresh ----
\* Formal concurrency and refresh-policy model for:
\*   packages/oar-runtime/src/observed-quota.ts
\*   apps/daemon/src/runtime/oar/runner-accounts/quota-refresh-policy.ts
\*   apps/daemon/src/runtime/oar/runner-accounts/probe.ts
\*   apps/daemon/src/runtime/oar/runner-accounts.ts
\*   apps/daemon/src/machine-oar-runner/capabilities.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "observeMarksDirty"          passive live quota sets proberDirty = TRUE
\*   "observeDropsScoped"         passive live merge drops model-scoped windows
\*   "autoIgnoresBackoff"         automatic refresh probes during active 429 backoff
\*   "backoffClearsUsage"         429 probe failure discards previously cached usage
\*   "staleProbeClobbersObserved" in-flight probe overwrites newer live observation

EXTENDS Naturals

CONSTANTS Mut

VARIABLES
  accountWindow,
  scopedWindowPresent,
  cachedUsagePresent,
  proberDirty,
  probeInFlight,
  probeForce,
  probeStartGen,
  observedGen,
  backoffStrikes,
  backoffActive,
  withinTtl,
  exhaustedResetPassed,
  presencePending,
  observeDirtied,
  observeDroppedScoped,
  autoProbedWhileBlocked,
  backoffClearedUsage,
  lastCompletedWasStale

vars == <<accountWindow, scopedWindowPresent, cachedUsagePresent, proberDirty,
          probeInFlight, probeForce, probeStartGen, observedGen, backoffStrikes,
          backoffActive, withinTtl, exhaustedResetPassed, presencePending,
          observeDirtied, observeDroppedScoped, autoProbedWhileBlocked,
          backoffClearedUsage, lastCompletedWasStale>>

MaxGen == 2
MaxStrikes == 4

Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b

Init ==
  /\ accountWindow = "none"
  /\ scopedWindowPresent = FALSE
  /\ cachedUsagePresent = FALSE
  /\ proberDirty = FALSE
  /\ probeInFlight = FALSE
  /\ probeForce = FALSE
  /\ probeStartGen = 0
  /\ observedGen = 0
  /\ backoffStrikes = 0
  /\ backoffActive = FALSE
  /\ withinTtl = FALSE
  /\ exhaustedResetPassed = FALSE
  /\ presencePending = FALSE
  /\ observeDirtied = FALSE
  /\ observeDroppedScoped = FALSE
  /\ autoProbedWhileBlocked = FALSE
  /\ backoffClearedUsage = FALSE
  /\ lastCompletedWasStale = FALSE

\* Passive live quota frame from session.rawEvents()
ObserveLiveQuota ==
  /\ observedGen < MaxGen
  /\ accountWindow' = "observed_new"
  /\ scopedWindowPresent' =
       IF Mut = "observeDropsScoped" THEN FALSE ELSE scopedWindowPresent
  /\ cachedUsagePresent' = TRUE
  /\ proberDirty' =
       IF Mut = "observeMarksDirty" THEN TRUE ELSE proberDirty
  /\ observedGen' = observedGen + 1
  /\ presencePending' = TRUE
  /\ observeDirtied' = (observeDirtied \/ (~proberDirty /\ proberDirty'))
  /\ observeDroppedScoped' =
       (observeDroppedScoped \/ (scopedWindowPresent /\ ~scopedWindowPresent'))
  /\ UNCHANGED <<probeInFlight, probeForce, probeStartGen, backoffStrikes,
                 backoffActive, withinTtl, exhaustedResetPassed,
                 autoProbedWhileBlocked, backoffClearedUsage,
                 lastCompletedWasStale>>

\* Automatic periodic refresh tick (forceRefresh = FALSE)
AutoRefreshTick ==
  /\ ~probeInFlight
  /\ IF Mut = "autoIgnoresBackoff"
       THEN backoffActive
       ELSE /\ ~backoffActive
            /\ (~cachedUsagePresent \/ ~withinTtl \/ exhaustedResetPassed)
  /\ probeInFlight' = TRUE
  /\ probeForce' = FALSE
  /\ probeStartGen' = observedGen
  /\ autoProbedWhileBlocked' = (autoProbedWhileBlocked \/ backoffActive)
  /\ lastCompletedWasStale' = FALSE
  /\ UNCHANGED <<accountWindow, scopedWindowPresent, cachedUsagePresent,
                 proberDirty, observedGen, backoffStrikes, backoffActive,
                 withinTtl, exhaustedResetPassed, presencePending,
                 observeDirtied, observeDroppedScoped, backoffClearedUsage>>

\* Explicit manual refresh (forceRefresh = TRUE): bypasses TTL and 429 backoff
ManualRefresh ==
  /\ ~probeInFlight
  /\ proberDirty' = TRUE
  /\ probeInFlight' = TRUE
  /\ probeForce' = TRUE
  /\ probeStartGen' = observedGen
  /\ lastCompletedWasStale' = FALSE
  /\ UNCHANGED <<accountWindow, scopedWindowPresent, cachedUsagePresent,
                 observedGen, backoffStrikes, backoffActive, withinTtl,
                 exhaustedResetPassed, presencePending, observeDirtied,
                 observeDroppedScoped, autoProbedWhileBlocked,
                 backoffClearedUsage>>

\* Active CLI usage probe succeeded
ProbeSucceeds ==
  /\ probeInFlight
  /\ LET stale == probeStartGen < observedGen
     IN /\ accountWindow' =
             IF stale /\ Mut # "staleProbeClobbersObserved"
               THEN accountWindow
               ELSE "probed_active"
        /\ lastCompletedWasStale' = stale
  /\ scopedWindowPresent' = TRUE
  /\ cachedUsagePresent' = TRUE
  /\ proberDirty' = FALSE
  /\ probeInFlight' = FALSE
  /\ probeForce' = FALSE
  /\ backoffStrikes' = Max(0, backoffStrikes - 1)
  /\ backoffActive' = FALSE
  /\ withinTtl' = TRUE
  /\ exhaustedResetPassed' = FALSE
  /\ UNCHANGED <<probeStartGen, observedGen, presencePending, observeDirtied,
                 observeDroppedScoped, autoProbedWhileBlocked,
                 backoffClearedUsage>>

\* Active CLI usage probe failed with HTTP 429 / rate limit
ProbeRateLimited429 ==
  /\ probeInFlight
  /\ cachedUsagePresent' =
       IF Mut = "backoffClearsUsage" THEN FALSE ELSE cachedUsagePresent
  /\ proberDirty' = FALSE
  /\ probeInFlight' = FALSE
  /\ probeForce' = FALSE
  /\ backoffStrikes' = Min(MaxStrikes, backoffStrikes + 1)
  /\ backoffActive' = TRUE
  /\ backoffClearedUsage' =
       (backoffClearedUsage \/ (cachedUsagePresent /\ ~cachedUsagePresent'))
  /\ UNCHANGED <<accountWindow, scopedWindowPresent, probeStartGen, observedGen,
                 withinTtl, exhaustedResetPassed, presencePending,
                 observeDirtied, observeDroppedScoped, autoProbedWhileBlocked,
                 lastCompletedWasStale>>

\* Debounced presence flush
FlushPresence ==
  /\ presencePending
  /\ presencePending' = FALSE
  /\ UNCHANGED <<accountWindow, scopedWindowPresent, cachedUsagePresent,
                 proberDirty, probeInFlight, probeForce, probeStartGen,
                 observedGen, backoffStrikes, backoffActive, withinTtl,
                 exhaustedResetPassed, observeDirtied, observeDroppedScoped,
                 autoProbedWhileBlocked, backoffClearedUsage,
                 lastCompletedWasStale>>

\* Wall-clock advance expiring TTL, backoff, or an exhausted window reset
TimeAdvance ==
  /\ \/ (withinTtl /\ withinTtl' = FALSE /\ UNCHANGED <<backoffActive, exhaustedResetPassed>>)
     \/ (backoffActive /\ backoffActive' = FALSE /\ UNCHANGED <<withinTtl, exhaustedResetPassed>>)
     \/ (cachedUsagePresent /\ ~exhaustedResetPassed /\ exhaustedResetPassed' = TRUE /\ UNCHANGED <<withinTtl, backoffActive>>)
  /\ UNCHANGED <<accountWindow, scopedWindowPresent, cachedUsagePresent,
                 proberDirty, probeInFlight, probeForce, probeStartGen,
                 observedGen, backoffStrikes, presencePending, observeDirtied,
                 observeDroppedScoped, autoProbedWhileBlocked,
                 backoffClearedUsage, lastCompletedWasStale>>

Next ==
  \/ ObserveLiveQuota
  \/ AutoRefreshTick
  \/ ManualRefresh
  \/ ProbeSucceeds
  \/ ProbeRateLimited429
  \/ FlushPresence
  \/ TimeAdvance

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ accountWindow \in {"none", "probed_active", "observed_new"}
  /\ scopedWindowPresent \in BOOLEAN
  /\ cachedUsagePresent \in BOOLEAN
  /\ proberDirty \in BOOLEAN
  /\ probeInFlight \in BOOLEAN
  /\ probeForce \in BOOLEAN
  /\ probeStartGen \in 0..MaxGen
  /\ observedGen \in 0..MaxGen
  /\ backoffStrikes \in 0..MaxStrikes
  /\ backoffActive \in BOOLEAN
  /\ withinTtl \in BOOLEAN
  /\ exhaustedResetPassed \in BOOLEAN
  /\ presencePending \in BOOLEAN
  /\ observeDirtied \in BOOLEAN
  /\ observeDroppedScoped \in BOOLEAN
  /\ autoProbedWhileBlocked \in BOOLEAN
  /\ backoffClearedUsage \in BOOLEAN
  /\ lastCompletedWasStale \in BOOLEAN

InvObserveNeverDirtiesProber == ~observeDirtied
InvObservePreservesScopedWindows == ~observeDroppedScoped
InvAutoRespectsBackoff == ~autoProbedWhileBlocked
InvBackoffRetainsUsage == ~backoffClearedUsage
InvStaleProbeNeverClobbersObserved ==
  lastCompletedWasStale => accountWindow = "observed_new"
====
