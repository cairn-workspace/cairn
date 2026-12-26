---- MODULE LocalHostColdBoot ----
\* Cold-boot lifecycle for `this-computer` mode in apps/nsh:
\*   - `selectedHost` tracks the saved/booting host identity (used for cache keys).
\*   - `readyHost` tracks a resolved host carrying a non-empty HTTP(S) origin.
\*   - Restoring `openTask` from cache before `startThisComputer()` resolves must
\*     never issue a fetch with an empty URL or show an error toast; once the live
\*     bootstrap finishes after `readyHost` is set, restored tabs must load.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "setUnreadyHost"    publishes `this-computer` into `readyHost` before it
\*                       has an origin, causing empty-URL fetches and toasts
\*   "skipPostReadySync" omits syncing restored open-task tabs when live
\*                       bootstrap completes after the local host becomes ready

EXTENDS Naturals

CONSTANT Mut

VARIABLES
  selectedHost,
  readyHost,
  bootstrap,
  openTask,
  liveSynced,
  emptyUrlFetches,
  errorToasts

vars == <<selectedHost, readyHost, bootstrap, openTask, liveSynced, emptyUrlFetches, errorToasts>>

Init ==
  /\ selectedHost = "none"
  /\ readyHost = "none"
  /\ bootstrap = "empty"
  /\ openTask = "closed"
  /\ liveSynced = FALSE
  /\ emptyUrlFetches = 0
  /\ errorToasts = 0

LoadSavedLocal ==
  /\ selectedHost = "none"
  /\ selectedHost' = "local_booting"
  /\ IF Mut = "setUnreadyHost"
       THEN readyHost' = "ready"
       ELSE readyHost' = "none"
  /\ UNCHANGED <<bootstrap, openTask, liveSynced, emptyUrlFetches, errorToasts>>

HydrateCache ==
  /\ selectedHost = "local_booting"
  /\ bootstrap = "empty"
  /\ bootstrap' = "cached"
  /\ UNCHANGED <<selectedHost, readyHost, openTask, liveSynced, emptyUrlFetches, errorToasts>>

RestoreOpenTask ==
  /\ selectedHost # "none"
  /\ bootstrap # "empty"
  /\ openTask = "closed"
  /\ IF readyHost = "ready" /\ selectedHost = "local_booting"
       THEN /\ openTask' = "restored"
            /\ emptyUrlFetches' = emptyUrlFetches + 1
            /\ errorToasts' = errorToasts + 1
     ELSE IF readyHost = "ready" /\ selectedHost = "local_ready"
       THEN /\ openTask' = "loaded"
            /\ UNCHANGED <<emptyUrlFetches, errorToasts>>
     ELSE /\ openTask' = "restored"
          /\ UNCHANGED <<emptyUrlFetches, errorToasts>>
  /\ UNCHANGED <<selectedHost, readyHost, bootstrap, liveSynced>>

LocalHostReady ==
  /\ selectedHost = "local_booting"
  /\ selectedHost' = "local_ready"
  /\ readyHost' = "ready"
  /\ UNCHANGED <<bootstrap, openTask, liveSynced, emptyUrlFetches, errorToasts>>

LiveBootstrapDone ==
  /\ selectedHost = "local_ready"
  /\ readyHost = "ready"
  /\ bootstrap # "live"
  /\ bootstrap' = "live"
  /\ liveSynced' = TRUE
  /\ IF Mut # "skipPostReadySync" /\ openTask = "restored"
       THEN openTask' = "loaded"
       ELSE openTask' = openTask
  /\ UNCHANGED <<selectedHost, readyHost, emptyUrlFetches, errorToasts>>

Next ==
  \/ LoadSavedLocal
  \/ HydrateCache
  \/ RestoreOpenTask
  \/ LocalHostReady
  \/ LiveBootstrapDone

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ selectedHost \in {"none", "local_booting", "local_ready"}
  /\ readyHost \in {"none", "ready"}
  /\ bootstrap \in {"empty", "cached", "live"}
  /\ openTask \in {"closed", "restored", "loaded"}
  /\ liveSynced \in BOOLEAN
  /\ emptyUrlFetches \in Nat
  /\ errorToasts \in Nat

NoEmptyUrlFetch == emptyUrlFetches = 0

NoColdBootErrorToast == errorToasts = 0

ReadyHostHasOrigin == (readyHost = "ready") => (selectedHost = "local_ready")

OpenTaskLoadsAfterLive ==
  (liveSynced = TRUE /\ openTask # "closed") => (openTask = "loaded")
====
