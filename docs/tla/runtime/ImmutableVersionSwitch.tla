---- MODULE ImmutableVersionSwitch ----
\* Formal safety model for immutable generation directories and atomic pointer
\* switching in the Cairn desktop updater (#7934, #9250):
\*   apps/nsh/native/src/version_store.rs
\*   apps/nsh/native/src/version_updater.rs
\*   apps/nsh/native/launcher/cairn-launcher.rs
\*   docs/architecture/09-clients-realtime-and-local-first.md
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "inplaceRenameLive"        overwrite files inside a generation a process still runs from
\*   "gcDeletesActive"          garbage-collect a generation referenced by active process leases
\*   "gcDeletesStagedCandidate" garbage-collect a staged candidate before pointer activation
\*   "deleteArchiveOnFail"      on failed boot, drop archive evidence while still rolling back
\*   "failBootKeepsCandidate"   on failed boot, keep current on candidate instead of rolling back
\*   "retiredJunkBlocksUpdate"  retired directory junk blocks candidate activation
\*   "switchToMissingGen"       switch current pointer to a non-materialized generation

EXTENDS FiniteSets

CONSTANTS Mut

GenNames == {"g1", "g2"}
Procs == {"p1", "p2"}
NoProc == "none"

VARIABLES
  current,
  previous,
  lastGood,
  rollbackTo,
  present,
  intact,
  procGen,
  pendingBoot,
  stagingLease,
  archiveKept,
  lastResult,
  retiredJunk,
  blockedByRetired

vars == <<current, previous, lastGood, rollbackTo, present, intact, procGen,
          pendingBoot, stagingLease, archiveKept, lastResult, retiredJunk, blockedByRetired>>

Init ==
  /\ current = "g1"
  /\ previous = "g1"
  /\ lastGood = "g1"
  /\ rollbackTo = "g1"
  /\ present = {"g1"}
  /\ intact = [g \in GenNames |-> TRUE]
  /\ procGen = [p \in Procs |-> NoProc]
  /\ pendingBoot = NoProc
  /\ stagingLease = NoProc
  /\ archiveKept = TRUE
  /\ lastResult = "none"
  /\ retiredJunk = FALSE
  /\ blockedByRetired = FALSE

\* Unpack into a fresh staging directory and rename into a brand-new generation.
Materialize(g) ==
  /\ stagingLease = NoProc
  /\ g \in GenNames
  /\ g \notin present
  /\ present' = present \cup {g}
  /\ intact' = [intact EXCEPT ![g] = TRUE]
  /\ stagingLease' = g
  /\ archiveKept' = TRUE
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, procGen, pendingBoot,
                 lastResult, retiredJunk, blockedByRetired>>

\* Release the RAII staging lease if staging aborts before activation.
AbortStaging ==
  /\ stagingLease # NoProc
  /\ stagingLease' = NoProc
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, present, intact,
                 procGen, pendingBoot, archiveKept, lastResult, retiredJunk,
                 blockedByRetired>>

\* Publish one atomic current.json switch; running processes are never killed.
SwitchToCandidate(g) ==
  /\ pendingBoot = NoProc
  /\ (g \in present \/ Mut = "switchToMissingGen")
  /\ g # current
  /\ previous' = current
  /\ rollbackTo' = lastGood
  /\ current' = g
  /\ pendingBoot' = g
  /\ stagingLease' = (IF stagingLease = g THEN NoProc ELSE stagingLease)
  /\ archiveKept' = TRUE
  /\ lastResult' = "none"
  /\ blockedByRetired' = (Mut = "retiredJunkBlocksUpdate" /\ retiredJunk)
  /\ UNCHANGED <<lastGood, present, intact, procGen, retiredJunk>>

BootHealthy ==
  /\ pendingBoot \in GenNames
  /\ lastGood' = pendingBoot
  /\ previous' = pendingBoot
  /\ rollbackTo' = pendingBoot
  /\ pendingBoot' = NoProc
  /\ lastResult' = "ok"
  /\ archiveKept' = TRUE
  /\ UNCHANGED <<current, present, intact, procGen, stagingLease, retiredJunk, blockedByRetired>>

BootFailed ==
  /\ pendingBoot \in GenNames
  /\ current' = (IF Mut = "failBootKeepsCandidate" THEN current ELSE rollbackTo)
  /\ previous' = rollbackTo
  /\ archiveKept' = (Mut # "deleteArchiveOnFail")
  /\ lastResult' = "failed"
  /\ pendingBoot' = NoProc
  /\ UNCHANGED <<lastGood, rollbackTo, present, intact, procGen, stagingLease,
                 retiredJunk, blockedByRetired>>

ProcessStarts ==
  /\ \E p \in Procs : procGen[p] = NoProc
  /\ \E p \in Procs :
       /\ procGen[p] = NoProc
       /\ procGen' = [procGen EXCEPT ![p] = current]
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, present, intact,
                 pendingBoot, stagingLease, archiveKept, lastResult, retiredJunk, blockedByRetired>>

ProcessExits ==
  /\ \E p \in Procs :
       /\ procGen[p] # NoProc
       /\ procGen' = [procGen EXCEPT ![p] = NoProc]
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, present, intact,
                 pendingBoot, stagingLease, archiveKept, lastResult, retiredJunk, blockedByRetired>>

SafeGcCollect(g) ==
  /\ Mut # "gcDeletesActive"
  /\ Mut # "gcDeletesStagedCandidate"
  /\ g \in present
  /\ g # current
  /\ g # lastGood
  /\ g # previous
  /\ g # pendingBoot
  /\ g # stagingLease
  /\ \A p \in Procs : procGen[p] # g
  /\ present' = present \ {g}
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, intact, procGen,
                 pendingBoot, stagingLease, archiveKept, lastResult, retiredJunk, blockedByRetired>>

BadGcCollectLeased(g) ==
  /\ Mut = "gcDeletesActive"
  /\ g \in present
  /\ g # current
  /\ \E p \in Procs : procGen[p] = g
  /\ present' = present \ {g}
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, intact, procGen,
                 pendingBoot, stagingLease, archiveKept, lastResult, retiredJunk, blockedByRetired>>

BadGcCollectStaged(g) ==
  /\ Mut = "gcDeletesStagedCandidate"
  /\ g \in present
  /\ g = stagingLease
  /\ g # current
  /\ g # lastGood
  /\ g # previous
  /\ g # pendingBoot
  /\ \A p \in Procs : procGen[p] # g
  /\ present' = present \ {g}
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, intact, procGen,
                 pendingBoot, stagingLease, archiveKept, lastResult, retiredJunk, blockedByRetired>>

BadInPlaceOverwrite(g) ==
  /\ Mut = "inplaceRenameLive"
  /\ g \in present
  /\ \E p \in Procs : procGen[p] = g
  /\ intact' = [intact EXCEPT ![g] = FALSE]
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, present, procGen,
                 pendingBoot, stagingLease, archiveKept, lastResult, retiredJunk, blockedByRetired>>

\* External activity in retired/ is always possible, so Next never deadlocks.
ToggleRetiredJunk ==
  /\ retiredJunk' = ~retiredJunk
  /\ UNCHANGED <<current, previous, lastGood, rollbackTo, present, intact, procGen,
                 pendingBoot, stagingLease, archiveKept, lastResult, blockedByRetired>>

Next ==
  \/ \E g \in GenNames : Materialize(g)
  \/ AbortStaging
  \/ \E g \in GenNames : SwitchToCandidate(g)
  \/ BootHealthy
  \/ BootFailed
  \/ ProcessStarts
  \/ ProcessExits
  \/ \E g \in GenNames : SafeGcCollect(g)
  \/ \E g \in GenNames : BadGcCollectLeased(g)
  \/ \E g \in GenNames : BadGcCollectStaged(g)
  \/ \E g \in GenNames : BadInPlaceOverwrite(g)
  \/ ToggleRetiredJunk

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ current \in GenNames
  /\ previous \in GenNames
  /\ lastGood \in GenNames
  /\ rollbackTo \in GenNames
  /\ present \subseteq GenNames
  /\ intact \in [GenNames -> BOOLEAN]
  /\ procGen \in [Procs -> {"none", "g1", "g2"}]
  /\ pendingBoot \in {"none", "g1", "g2"}
  /\ stagingLease \in {"none", "g1", "g2"}
  /\ archiveKept \in BOOLEAN
  /\ lastResult \in {"none", "ok", "failed"}
  /\ retiredJunk \in BOOLEAN
  /\ blockedByRetired \in BOOLEAN

CurrentPointerAlwaysValidGeneration ==
  /\ current \in present
  /\ lastGood \in present
  /\ previous \in present
  /\ (pendingBoot # NoProc) => (pendingBoot \in present)

RunningProcessNeverSeesMutatedDir ==
  \A g \in GenNames :
    (\E p \in Procs : procGen[p] = g) => intact[g]

ActiveLeasesSurviveGc ==
  \A p \in Procs :
    (procGen[p] # NoProc) => (procGen[p] \in present)

StagedCandidateSurvivesGc ==
  (stagingLease # NoProc) => (stagingLease \in present)

FailedBootRollsBackToLastGood ==
  (pendingBoot = NoProc /\ lastResult = "failed") => (current = lastGood)

FailureArchiveRetained ==
  lastResult = "failed" => archiveKept

UpdateNeverBlockedByRetiredDir ==
  ~blockedByRetired

====
