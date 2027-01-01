---- MODULE CloudServerMigration ----
\* One-click local-to-cloud server migration lifecycle:
\*   idle -> bootstrapping -> exporting -> importing -> verifying_health
\*   -> backing_up_local -> deleting_local -> done (or failed on any step).
\*
\* Live local server data must never be deleted unless cloud health verification
\* passed and a verified compact local .tar.gz backup archive was saved first.
\* Any step failure rolls back/stops while preserving live local server data.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "deleteBeforeHealthCheck"  deletes local data without verifying cloud health
\*   "deleteWithoutBackup"      deletes local data without saving a valid backup
\*   "deleteOnFailure"          deletes local data even when a migration step fails

EXTENDS Naturals

CONSTANT Mut

VARIABLES
  phase,
  targetBootstrapped,
  targetImported,
  targetHealthy,
  litestreamEnabled,
  localBackupSaved,
  localBackupValid,
  localDataPresent,
  localRunnerConnected

vars == <<
  phase,
  targetBootstrapped,
  targetImported,
  targetHealthy,
  litestreamEnabled,
  localBackupSaved,
  localBackupValid,
  localDataPresent,
  localRunnerConnected
>>

Phases == {
  "idle",
  "bootstrapping",
  "exporting",
  "importing",
  "verifying_health",
  "backing_up_local",
  "deleting_local",
  "done",
  "failed"
}

Init ==
  /\ phase = "idle"
  /\ targetBootstrapped = FALSE
  /\ targetImported = FALSE
  /\ targetHealthy = FALSE
  /\ litestreamEnabled = FALSE
  /\ localBackupSaved = FALSE
  /\ localBackupValid = FALSE
  /\ localDataPresent = TRUE
  /\ localRunnerConnected = FALSE

StartBootstrap ==
  /\ phase = "idle"
  /\ phase' = "bootstrapping"
  /\ UNCHANGED <<targetBootstrapped, targetImported, targetHealthy, litestreamEnabled,
                 localBackupSaved, localBackupValid, localDataPresent, localRunnerConnected>>

BootstrapSucceed ==
  /\ phase = "bootstrapping"
  /\ targetBootstrapped' = TRUE
  /\ litestreamEnabled' \in BOOLEAN
  /\ phase' = "exporting"
  /\ UNCHANGED <<targetImported, targetHealthy, localBackupSaved, localBackupValid,
                 localDataPresent, localRunnerConnected>>

ExportSucceed ==
  /\ phase = "exporting"
  /\ phase' = "importing"
  /\ UNCHANGED <<targetBootstrapped, targetImported, targetHealthy, litestreamEnabled,
                 localBackupSaved, localBackupValid, localDataPresent, localRunnerConnected>>

ImportSucceed ==
  /\ phase = "importing"
  /\ targetImported' = TRUE
  /\ localRunnerConnected' = (Mut # "skipRunnerReconnect")
  /\ phase' = IF Mut = "deleteBeforeHealthCheck" THEN "backing_up_local" ELSE "verifying_health"
  /\ UNCHANGED <<targetBootstrapped, targetHealthy, litestreamEnabled,
                 localBackupSaved, localBackupValid, localDataPresent>>

HealthVerifySucceed ==
  /\ phase = "verifying_health"
  /\ targetImported = TRUE
  /\ targetHealthy' = TRUE
  /\ phase' = IF Mut = "deleteWithoutBackup" THEN "deleting_local" ELSE "backing_up_local"
  /\ UNCHANGED <<targetBootstrapped, targetImported, litestreamEnabled,
                 localBackupSaved, localBackupValid, localDataPresent, localRunnerConnected>>

LocalBackupSucceed ==
  /\ phase = "backing_up_local"
  /\ localBackupSaved' = TRUE
  /\ localBackupValid' = TRUE
  /\ phase' = "deleting_local"
  /\ UNCHANGED <<targetBootstrapped, targetImported, targetHealthy, litestreamEnabled,
                 localDataPresent, localRunnerConnected>>

DeleteLocalSucceed ==
  /\ phase = "deleting_local"
  /\ (Mut = "deleteBeforeHealthCheck" \/ targetHealthy = TRUE)
  /\ (Mut = "deleteWithoutBackup" \/ (localBackupSaved = TRUE /\ localBackupValid = TRUE))
  /\ localDataPresent' = FALSE
  /\ phase' = "done"
  /\ UNCHANGED <<targetBootstrapped, targetImported, targetHealthy, litestreamEnabled,
                 localBackupSaved, localBackupValid, localRunnerConnected>>

StepFail ==
  /\ phase \in {"bootstrapping", "exporting", "importing", "verifying_health", "backing_up_local"}
  /\ phase' = "failed"
  /\ localDataPresent' = IF Mut = "deleteOnFailure" THEN FALSE ELSE localDataPresent
  /\ UNCHANGED <<targetBootstrapped, targetImported, targetHealthy, litestreamEnabled,
                 localBackupSaved, localBackupValid, localRunnerConnected>>

Next ==
  \/ StartBootstrap
  \/ BootstrapSucceed
  \/ ExportSucceed
  \/ ImportSucceed
  \/ HealthVerifySucceed
  \/ LocalBackupSucceed
  \/ DeleteLocalSucceed
  \/ StepFail

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in Phases
  /\ targetBootstrapped \in BOOLEAN
  /\ targetImported \in BOOLEAN
  /\ targetHealthy \in BOOLEAN
  /\ litestreamEnabled \in BOOLEAN
  /\ localBackupSaved \in BOOLEAN
  /\ localBackupValid \in BOOLEAN
  /\ localDataPresent \in BOOLEAN
  /\ localRunnerConnected \in BOOLEAN

NoLocalDeleteWithoutHealthyTarget ==
  ~localDataPresent => targetHealthy

NoLocalDeleteWithoutValidBackup ==
  ~localDataPresent => (localBackupSaved /\ localBackupValid)

FailurePreservesLocalData ==
  phase = "failed" => localDataPresent

LocalRunnerStaysConnected ==
  phase = "done" => localRunnerConnected
====
