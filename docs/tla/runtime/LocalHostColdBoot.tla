------------------------- MODULE LocalHostColdBoot -------------------------
EXTENDS Naturals

CONSTANTS Mut

VARIABLES selected, bootState, hostOrigin, cacheHydrated, taskTabOpen, badFetchCount, goodFetchCount

vars == <<selected, bootState, hostOrigin, cacheHydrated, taskTabOpen, badFetchCount, goodFetchCount>>

SelectedValues == {"none", "this_computer", "remote"}
BootValues == {"idle", "booting", "ready", "failed"}
OriginValues == {"none", "empty", "http_local", "http_remote"}

TypeOK ==
  /\ selected \in SelectedValues
  /\ bootState \in BootValues
  /\ hostOrigin \in OriginValues
  /\ cacheHydrated \in BOOLEAN
  /\ taskTabOpen \in BOOLEAN
  /\ badFetchCount \in 0..3
  /\ goodFetchCount \in 0..3

Init ==
  /\ selected = "none"
  /\ bootState = "idle"
  /\ hostOrigin = "none"
  /\ cacheHydrated = FALSE
  /\ taskTabOpen = FALSE
  /\ badFetchCount = 0
  /\ goodFetchCount = 0

SelectThisComputer ==
  /\ selected = "none"
  /\ selected' = "this_computer"
  /\ bootState' = "booting"
  /\ hostOrigin' = IF Mut = "publishEmptyHost" THEN "empty" ELSE IF Mut = "publishLocalBeforeReady" THEN "http_local" ELSE "none"
  /\ UNCHANGED <<cacheHydrated, taskTabOpen, badFetchCount, goodFetchCount>>

SelectRemote ==
  /\ selected = "none"
  /\ selected' = "remote"
  /\ bootState' = "ready"
  /\ hostOrigin' = "http_remote"
  /\ UNCHANGED <<cacheHydrated, taskTabOpen, badFetchCount, goodFetchCount>>

HydrateCache ==
  /\ selected /= "none"
  /\ ~cacheHydrated
  /\ cacheHydrated' = TRUE
  /\ taskTabOpen' = TRUE
  /\ UNCHANGED <<selected, bootState, hostOrigin, badFetchCount, goodFetchCount>>

LocalBootSucceeds ==
  /\ selected = "this_computer"
  /\ bootState = "booting"
  /\ bootState' = "ready"
  /\ hostOrigin' = "http_local"
  /\ UNCHANGED <<selected, cacheHydrated, taskTabOpen, badFetchCount, goodFetchCount>>

LocalBootFails ==
  /\ selected = "this_computer"
  /\ bootState = "booting"
  /\ bootState' = "failed"
  /\ hostOrigin' = IF Mut = "publishEmptyHost" THEN "empty" ELSE "none"
  /\ UNCHANGED <<selected, cacheHydrated, taskTabOpen, badFetchCount, goodFetchCount>>

TriggerTaskFetch ==
  /\ taskTabOpen
  /\ IF hostOrigin \in {"http_local", "http_remote"}
     THEN /\ goodFetchCount < 3
          /\ goodFetchCount' = goodFetchCount + 1
          /\ UNCHANGED badFetchCount
     ELSE IF hostOrigin = "empty" /\ Mut \in {"publishEmptyHost", "allowEmptyFetch"}
          THEN /\ badFetchCount < 3
               /\ badFetchCount' = badFetchCount + 1
               /\ UNCHANGED goodFetchCount
          ELSE IF hostOrigin = "none" /\ Mut = "allowEmptyFetch"
               THEN /\ badFetchCount < 3
                    /\ badFetchCount' = badFetchCount + 1
                    /\ UNCHANGED goodFetchCount
               ELSE UNCHANGED <<badFetchCount, goodFetchCount>>
  /\ UNCHANGED <<selected, bootState, hostOrigin, cacheHydrated, taskTabOpen>>

SignOut ==
  /\ selected /= "none"
  /\ selected' = "none"
  /\ bootState' = "idle"
  /\ hostOrigin' = IF Mut = "staleOriginOnSignOut" THEN hostOrigin ELSE "none"
  /\ cacheHydrated' = FALSE
  /\ taskTabOpen' = FALSE
  /\ UNCHANGED <<badFetchCount, goodFetchCount>>

Next ==
  \/ SelectThisComputer
  \/ SelectRemote
  \/ HydrateCache
  \/ LocalBootSucceeds
  \/ LocalBootFails
  \/ TriggerTaskFetch
  \/ SignOut

Spec == Init /\ [][Next]_vars

NoEmptyUrlInHostConfig == hostOrigin /= "empty"
NoFetchWithoutReadyOrigin == badFetchCount = 0
ReadyHostMatchesBoot == (selected = "this_computer" /\ bootState /= "ready") => hostOrigin = "none"
SignOutClearsHost == (selected = "none") => hostOrigin = "none"

=============================================================================
