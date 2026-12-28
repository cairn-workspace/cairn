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
\*   "autoProbesManualMode"       automatic refresh probes a manual-source account (e.g. Antigravity)
\*   "allowConcurrentProbes"      concurrent manual refresh launches duplicate in-flight probes
\*   "failureClearsUsage"         generic probe failure discards previously cached usage

EXTENDS Naturals

CONSTANTS Mut

VARIABLES
  refreshMode,
  accountWindow,
  scopedWindowPresent,
  cachedUsagePresent,
  proberDirty,
  probeInFlight,
  concurrentProbes,
  probeForce,
  probeStartGen,
  observedGen,
  backoffStrikes,
  backoffActive,
  withinTtl,
  exhaustedResetPassed,
  presencePending,
  lastErrorPresent,
  observeDirtied,
  observeDroppedScoped,
  autoProbedWhileBlocked,
  autoProbedManual,
  backoffClearedUsage,
  failureClearedUsage,
  lastCompletedWasStale

vars == <<refreshMode, accountWindow, scopedWindowPresent, cachedUsagePresent,
          proberDirty, probeInFlight, concurrentProbes, probeForce,
          probeStartGen, observedGen, backoffStrikes, backoffActive,
          withinTtl, exhaustedResetPassed, presencePending, lastErrorPresent,
          observeDirtied, observeDroppedScoped, autoProbedWhileBlocked,
          autoProbedManual, backoffClearedUsage, failureClearedUsage,
          lastCompletedWasStale>>

MaxGen == 2
MaxStrikes == 4

Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b

Init ==
  /\ refreshMode \in {"passive_ttl", "manual"}
  /\ accountWindow = "none"
  /\ scopedWindowPresent = FALSE
  /\ cachedUsagePresent = FALSE
  /\ proberDirty = FALSE
  /\ probeInFlight = FALSE
  /\ concurrentProbes = 0
  /\ probeForce = FALSE
  /\ probeStartGen = 0
  /\ observedGen = 0
  /\ backoffStrikes = 0
  /\ backoffActive = FALSE
  /\ withinTtl = FALSE
  /\ exhaustedResetPassed = FALSE
  /\ presencePending = FALSE
  /\ lastErrorPresent = FALSE
  /\ observeDirtied = FALSE
  /\ observeDroppedScoped = FALSE
  /\ autoProbedWhileBlocked = FALSE
  /\ autoProbedManual = FALSE
  /\ backoffClearedUsage = FALSE
  /\ failureClearedUsage = FALSE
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
  /\ UNCHANGED <<refreshMode, probeInFlight, concurrentProbes, probeForce,
                 probeStartGen, backoffStrikes, backoffActive, withinTtl,
                 exhaustedResetPassed, lastErrorPresent,
                 autoProbedWhileBlocked, autoProbedManual, backoffClearedUsage,
                 failureClearedUsage, lastCompletedWasStale>>

\* Automatic periodic refresh tick (forceRefresh = FALSE)
AutoRefreshTick ==
  /\ ~probeInFlight
  /\ IF Mut = "autoIgnoresBackoff" THEN
       /\ refreshMode = "passive_ttl"
       /\ backoffActive
     ELSE IF Mut = "autoProbesManualMode" THEN
       /\ refreshMode = "manual"
       /\ ~backoffActive
     ELSE
       /\ refreshMode = "passive_ttl"
       /\ ~backoffActive
       /\ (~cachedUsagePresent \/ ~withinTtl \/ exhaustedResetPassed)
  /\ probeInFlight' = TRUE
  /\ concurrentProbes' = 1
  /\ probeForce' = FALSE
  /\ probeStartGen' = observedGen
  /\ autoProbedWhileBlocked' = (autoProbedWhileBlocked \/ backoffActive)
  /\ autoProbedManual' = (autoProbedManual \/ (refreshMode = "manual"))
  /\ lastCompletedWasStale' = FALSE
  /\ UNCHANGED <<refreshMode, accountWindow, scopedWindowPresent,
                 cachedUsagePresent, proberDirty, observedGen, backoffStrikes,
                 backoffActive, withinTtl, exhaustedResetPassed,
                 presencePending, lastErrorPresent, observeDirtied,
                 observeDroppedScoped, backoffClearedUsage,
                 failureClearedUsage>>

\* Explicit manual refresh (forceRefresh = TRUE): bypasses TTL, backoff, and manual-only mode;
\* deduplicates per-account while a probe is already in flight
ManualRefresh ==
  /\ IF ~probeInFlight THEN
       /\ proberDirty' = TRUE
       /\ probeInFlight' = TRUE
       /\ concurrentProbes' = 1
       /\ probeForce' = TRUE
       /\ probeStartGen' = observedGen
       /\ lastCompletedWasStale' = FALSE
     ELSE
       /\ Mut = "allowConcurrentProbes"
       /\ concurrentProbes < 2
       /\ concurrentProbes' = concurrentProbes + 1
       /\ UNCHANGED <<proberDirty, probeInFlight, probeForce, probeStartGen,
                      lastCompletedWasStale>>
  /\ UNCHANGED <<refreshMode, accountWindow, scopedWindowPresent,
                 cachedUsagePresent, observedGen, backoffStrikes,
                 backoffActive, withinTtl, exhaustedResetPassed,
                 presencePending, lastErrorPresent, observeDirtied,
                 observeDroppedScoped, autoProbedWhileBlocked,
                 autoProbedManual, backoffClearedUsage, failureClearedUsage>>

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
  /\ concurrentProbes' = 0
  /\ probeForce' = FALSE
  /\ backoffStrikes' = Max(0, backoffStrikes - 1)
  /\ backoffActive' = FALSE
  /\ withinTtl' = TRUE
  /\ exhaustedResetPassed' = FALSE
  /\ lastErrorPresent' = FALSE
  /\ UNCHANGED <<refreshMode, probeStartGen, observedGen, presencePending,
                 observeDirtied, observeDroppedScoped, autoProbedWhileBlocked,
                 autoProbedManual, backoffClearedUsage, failureClearedUsage>>

\* Active CLI usage probe failed with HTTP 429 / rate limit
ProbeRateLimited429 ==
  /\ probeInFlight
  /\ cachedUsagePresent' =
       IF Mut = "backoffClearsUsage" THEN FALSE ELSE cachedUsagePresent
  /\ proberDirty' = FALSE
  /\ probeInFlight' = FALSE
  /\ concurrentProbes' = 0
  /\ probeForce' = FALSE
  /\ backoffStrikes' = Min(MaxStrikes, backoffStrikes + 1)
  /\ backoffActive' = TRUE
  /\ lastErrorPresent' = TRUE
  /\ backoffClearedUsage' =
       (backoffClearedUsage \/ (cachedUsagePresent /\ ~cachedUsagePresent'))
  /\ UNCHANGED <<refreshMode, accountWindow, scopedWindowPresent,
                 probeStartGen, observedGen, withinTtl, exhaustedResetPassed,
                 presencePending, observeDirtied, observeDroppedScoped,
                 autoProbedWhileBlocked, autoProbedManual, failureClearedUsage,
                 lastCompletedWasStale>>

\* Active probe failed with a non-429 error (network/auth/timeout): retain cache, surface error
ProbeFailedGeneric ==
  /\ probeInFlight
  /\ cachedUsagePresent' =
       IF Mut = "failureClearsUsage" THEN FALSE ELSE cachedUsagePresent
  /\ proberDirty' = FALSE
  /\ probeInFlight' = FALSE
  /\ concurrentProbes' = 0
  /\ probeForce' = FALSE
  /\ lastErrorPresent' = TRUE
  /\ failureClearedUsage' =
       (failureClearedUsage \/ (cachedUsagePresent /\ ~cachedUsagePresent'))
  /\ UNCHANGED <<refreshMode, accountWindow, scopedWindowPresent,
                 probeStartGen, observedGen, backoffStrikes, backoffActive,
                 withinTtl, exhaustedResetPassed, presencePending,
                 observeDirtied, observeDroppedScoped, autoProbedWhileBlocked,
                 autoProbedManual, backoffClearedUsage, lastCompletedWasStale>>

\* Debounced presence flush
FlushPresence ==
  /\ presencePending
  /\ presencePending' = FALSE
  /\ UNCHANGED <<refreshMode, accountWindow, scopedWindowPresent,
                 cachedUsagePresent, proberDirty, probeInFlight,
                 concurrentProbes, probeForce, probeStartGen, observedGen,
                 backoffStrikes, backoffActive, withinTtl,
                 exhaustedResetPassed, lastErrorPresent, observeDirtied,
                 observeDroppedScoped, autoProbedWhileBlocked,
                 autoProbedManual, backoffClearedUsage, failureClearedUsage,
                 lastCompletedWasStale>>

\* Wall-clock advance expiring TTL, backoff, or an exhausted window reset
TimeAdvance ==
  /\ \/ (withinTtl /\ withinTtl' = FALSE /\ UNCHANGED <<backoffActive, exhaustedResetPassed>>)
     \/ (backoffActive /\ backoffActive' = FALSE /\ UNCHANGED <<withinTtl, exhaustedResetPassed>>)
     \/ (cachedUsagePresent /\ ~exhaustedResetPassed /\ exhaustedResetPassed' = TRUE /\ UNCHANGED <<withinTtl, backoffActive>>)
  /\ UNCHANGED <<refreshMode, accountWindow, scopedWindowPresent,
                 cachedUsagePresent, proberDirty, probeInFlight,
                 concurrentProbes, probeForce, probeStartGen, observedGen,
                 backoffStrikes, presencePending, lastErrorPresent,
                 observeDirtied, observeDroppedScoped, autoProbedWhileBlocked,
                 autoProbedManual, backoffClearedUsage, failureClearedUsage,
                 lastCompletedWasStale>>

Next ==
  \/ ObserveLiveQuota
  \/ AutoRefreshTick
  \/ ManualRefresh
  \/ ProbeSucceeds
  \/ ProbeRateLimited429
  \/ ProbeFailedGeneric
  \/ FlushPresence
  \/ TimeAdvance

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ refreshMode \in {"passive_ttl", "manual"}
  /\ accountWindow \in {"none", "probed_active", "observed_new"}
  /\ scopedWindowPresent \in BOOLEAN
  /\ cachedUsagePresent \in BOOLEAN
  /\ proberDirty \in BOOLEAN
  /\ probeInFlight \in BOOLEAN
  /\ concurrentProbes \in 0..2
  /\ probeForce \in BOOLEAN
  /\ probeStartGen \in 0..MaxGen
  /\ observedGen \in 0..MaxGen
  /\ backoffStrikes \in 0..MaxStrikes
  /\ backoffActive \in BOOLEAN
  /\ withinTtl \in BOOLEAN
  /\ exhaustedResetPassed \in BOOLEAN
  /\ presencePending \in BOOLEAN
  /\ lastErrorPresent \in BOOLEAN
  /\ observeDirtied \in BOOLEAN
  /\ observeDroppedScoped \in BOOLEAN
  /\ autoProbedWhileBlocked \in BOOLEAN
  /\ autoProbedManual \in BOOLEAN
  /\ backoffClearedUsage \in BOOLEAN
  /\ failureClearedUsage \in BOOLEAN
  /\ lastCompletedWasStale \in BOOLEAN

InvObserveNeverDirtiesProber == ~observeDirtied
InvObservePreservesScopedWindows == ~observeDroppedScoped
InvAutoRespectsBackoff == ~autoProbedWhileBlocked
InvAutoSkipsManualMode == ~autoProbedManual
InvSingleFlightProbe == concurrentProbes <= 1
InvBackoffRetainsUsage == ~backoffClearedUsage
InvFailureRetainsUsage == ~failureClearedUsage
InvStaleProbeNeverClobbersObserved ==
  lastCompletedWasStale => accountWindow = "observed_new"
====
