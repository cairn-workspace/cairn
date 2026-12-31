---- MODULE GenerationBootSupervisor ----
\* Formal safety model for generation activation, outer-supervisor boot health
\* rollback and archive retention (#7934 C3):
\*   apps/nsh/native/src/version_updater.rs
\*   apps/nsh/native/launcher/cairn-launcher.rs
\*   docs/architecture/09-clients-realtime-and-local-first.md
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "switchBeforeMaterialize"   switch current.json to a generation not yet materialized
\*   "ignorePendingCleared"      outer ignores pending-boot.json removal and rolls back after commit
\*   "deleteArchiveOnRollback"   outer drops the downloaded archive while rolling back
\*   "commitKeepsPending"        bridge writes ok outcome without clearing pending-boot.json
\*   "restageOverwritesRollbackTarget" restaging a newer candidate while pending overwrites rollback target with unbooted candidate
\*   "switchBeforePending"       switch current.json before writing pending-boot.json and fail/crash in between (#8754)
\*   "gcDeletesLastGood"         GC deletes lastGood generation after commit (#8940)
\*   "gcDeletesLeased"           GC deletes a leased generation after commit (#8940)

EXTENDS Naturals

CONSTANTS Mut

GenNames == {"g0", "g1", "g2"}
NoGen == "none"
MaxTicks == 3
Outcomes == {"none", "activated", "ok", "rolled-back"}

VARIABLES
  present,
  current,
  previous,
  lastGood,
  running,
  leased,
  pendingFile,
  pendingRollback,
  watch,
  ticks,
  archiveKept,
  outcome

vars == <<present, current, previous, lastGood, running, leased, pendingFile,
          pendingRollback, watch, ticks, archiveKept, outcome>>

Init ==
  /\ present = {"g0"}
  /\ current = "g0"
  /\ previous = NoGen
  /\ lastGood = "g0"
  /\ running = "g0"
  /\ leased = {}
  /\ pendingFile = FALSE
  /\ pendingRollback = "g0"
  /\ watch = FALSE
  /\ ticks = 0
  /\ archiveKept = TRUE
  /\ outcome = "none"

AcquireLease(g) ==
  /\ g \in present
  /\ g \notin leased
  /\ leased' = leased \cup {g}
  /\ UNCHANGED <<present, current, previous, lastGood, running, pendingFile,
                 pendingRollback, watch, ticks, archiveKept, outcome>>

ReleaseLease(g) ==
  /\ g \in leased
  /\ leased' = leased \ {g}
  /\ UNCHANGED <<present, current, previous, lastGood, running, pendingFile,
                 pendingRollback, watch, ticks, archiveKept, outcome>>

RetireOldGenerations(g) ==
  /\ ~pendingFile
  /\ g \in present
  /\ g # current
  /\ g # running
  /\ (Mut = "gcDeletesLastGood" \/ (g # lastGood /\ g # previous /\ g # pendingRollback))
  /\ (Mut = "gcDeletesLeased" \/ g \notin leased)
  /\ present' = present \ {g}
  /\ UNCHANGED <<current, previous, lastGood, running, leased, pendingFile,
                 pendingRollback, watch, ticks, archiveKept, outcome>>

MaterializeCandidate ==
  \E g \in {"g1", "g2"} :
    /\ g \notin present
    /\ present' = present \cup {g}
    /\ UNCHANGED <<current, previous, lastGood, running, leased, pendingFile,
                   pendingRollback, watch, ticks, archiveKept, outcome>>

\* C2/C3 staging materializes candidate before switching pointer. Old inner keeps
\* running from its untouched generation directory; only current.json changes.
StageAndSwitch(g) ==
  /\ g \in GenNames
  /\ g # current
  /\ (~pendingFile \/ g # lastGood)
  /\ (Mut = "switchBeforeMaterialize" \/ g \in present)
  /\ LET nextRollback ==
       IF pendingFile
         THEN IF Mut = "restageOverwritesRollbackTarget"
              THEN current
              ELSE pendingRollback
         ELSE lastGood
     IN
       /\ previous' = nextRollback
       /\ pendingRollback' = nextRollback
  /\ current' = g
  /\ pendingFile' = TRUE
  /\ outcome' = "activated"
  /\ archiveKept' = TRUE
  /\ UNCHANGED <<present, lastGood, running, leased, watch, ticks>>

SpawnCurrentInner ==
  /\ running = NoGen
  /\ running' = current
  /\ watch' = pendingFile
  /\ ticks' = 0
  /\ UNCHANGED <<present, current, previous, lastGood, leased, pendingFile,
                 pendingRollback, archiveKept, outcome>>

EffectiveWatch == IF Mut = "ignorePendingCleared"
                  THEN watch
                  ELSE IF pendingFile THEN watch ELSE FALSE

\* Outer poll while inner still runs: syncs watch from pending-boot.json first.
ObserveRunningPoll ==
  /\ running # NoGen
  /\ watch' = EffectiveWatch
  /\ UNCHANGED <<present, current, previous, lastGood, running, leased, pendingFile,
                 pendingRollback, ticks, archiveKept, outcome>>

\* Bridge mark_boot_healthy_core: checks current.json candidate, writes pointer with
\* previous = rollback target and outcome = ok, removes pending-boot.json.
CommitHealthy ==
  /\ pendingFile = TRUE
  /\ running = current
  /\ pendingFile' = (Mut = "commitKeepsPending")
  /\ lastGood' = current
  /\ previous' = pendingRollback
  /\ outcome' = "ok"
  /\ archiveKept' = TRUE
  /\ UNCHANGED <<present, current, running, leased, pendingRollback, watch, ticks>>

ObserveInnerExit ==
  /\ running # NoGen
  /\ IF EffectiveWatch
     THEN
       /\ current' = pendingRollback
       /\ previous' = NoGen
       /\ pendingFile' = FALSE
       /\ outcome' = "rolled-back"
       /\ archiveKept' = (Mut # "deleteArchiveOnRollback")
       /\ running' = NoGen
       /\ watch' = FALSE
       /\ UNCHANGED <<present, lastGood, leased, pendingRollback, ticks>>
     ELSE
       /\ running' = NoGen
       /\ watch' = FALSE
       /\ UNCHANGED <<present, current, previous, lastGood, leased, pendingFile,
                      pendingRollback, ticks, archiveKept, outcome>>

ObserveBootTimeout ==
  /\ watch = TRUE
  /\ pendingFile = TRUE
  /\ ticks = MaxTicks
  /\ running # NoGen
  /\ current' = pendingRollback
  /\ previous' = NoGen
  /\ pendingFile' = FALSE
  /\ outcome' = "rolled-back"
  /\ archiveKept' = (Mut # "deleteArchiveOnRollback")
  /\ running' = NoGen
  /\ watch' = FALSE
  /\ UNCHANGED <<present, lastGood, leased, pendingRollback, ticks>>

TickClock ==
  /\ ticks < MaxTicks
  /\ ticks' = ticks + 1
  /\ UNCHANGED <<present, current, previous, lastGood, running, leased, pendingFile,
                 pendingRollback, watch, archiveKept, outcome>>

BadGcDeletesRunning ==
  /\ Mut = "gcDeletesRunning"
  /\ running # NoGen
  /\ running # current
  /\ running # lastGood
  /\ running # pendingRollback
  /\ running \in present
  /\ present' = present \ {running}
  /\ UNCHANGED <<current, previous, lastGood, running, leased, pendingFile,
                 pendingRollback, watch, ticks, archiveKept, outcome>>

BadSwitchBeforePending(g) ==
  /\ Mut = "switchBeforePending"
  /\ g \in GenNames
  /\ g # current
  /\ g \in present
  /\ (~pendingFile \/ g # lastGood)
  /\ current' = g
  /\ previous' = IF pendingFile THEN pendingRollback ELSE lastGood
  /\ pendingFile' = FALSE
  /\ outcome' = "activated"
  /\ archiveKept' = TRUE
  /\ UNCHANGED <<present, lastGood, running, leased, pendingRollback, watch, ticks>>

Next ==
  \/ MaterializeCandidate
  \/ \E g \in GenNames : AcquireLease(g)
  \/ \E g \in GenNames : ReleaseLease(g)
  \/ \E g \in GenNames : RetireOldGenerations(g)
  \/ \E g \in GenNames : StageAndSwitch(g)
  \/ SpawnCurrentInner
  \/ ObserveRunningPoll
  \/ CommitHealthy
  \/ ObserveInnerExit
  \/ ObserveBootTimeout
  \/ TickClock
  \/ BadGcDeletesRunning
  \/ \E g \in GenNames : BadSwitchBeforePending(g)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ present \subseteq GenNames
  /\ current \in GenNames
  /\ previous \in GenNames \cup {NoGen}
  /\ lastGood \in GenNames
  /\ running \in GenNames \cup {NoGen}
  /\ leased \subseteq GenNames
  /\ pendingFile \in BOOLEAN
  /\ pendingRollback \in GenNames
  /\ watch \in BOOLEAN
  /\ ticks \in 0..MaxTicks
  /\ archiveKept \in BOOLEAN
  /\ outcome \in Outcomes

PointerAlwaysMaterialized ==
  /\ current \in present
  /\ lastGood \in present
  /\ pendingRollback \in present

RunningInnerDirKept ==
  (running # NoGen) => (running \in present)

LeasedGenerationsKept ==
  leased \subseteq present

PendingRollbackMatchesLastGood ==
  pendingFile => (pendingRollback = lastGood /\ lastGood # current)

HealthyCommitClearsPending ==
  outcome = "ok" => pendingFile = FALSE

RolledBackRestoresLastGood ==
  outcome = "rolled-back" => current = lastGood

RolledBackRetainsArchive ==
  outcome = "rolled-back" => archiveKept

UnbootedCandidateHasPendingWatch ==
  (current # lastGood) => pendingFile

====
