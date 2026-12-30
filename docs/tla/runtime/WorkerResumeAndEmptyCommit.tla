---- MODULE WorkerResumeAndEmptyCommit ----
EXTENDS Naturals

\* Models two worker-lifecycle safety properties:
\* 1. Disposing and resuming a worker preserves native session continuity on the
\*    same (runtime, account) by stripping refusable optional flags instead of
\*    falling back to a cold session, and injects a continuation handoff when
\*    crossing (runtime, account, runner) or losing nativeSessionId.
\* 2. Completing a worker turn with commits ahead of base (ahead > 0) but zero
\*    changed files (files = 0, no commitError, no fileListUnavailable) settles
\*    the receipt as no_changes and transitions the todo out of waiting_merge to
\*    done, while keeping commitError and fileListUnavailable protected.
\*
\* Mut selects "none" or a negative control:
\*   - "reopenWithoutStrip": breaks RefusableOptionStrippedOnSameAccountResume
\*   - "crossAccountNativeResume": breaks CrossAccountResumeUsesHandoffNotStaleNative
\*   - "emptyCommitStuckWaitingMerge": breaks EmptyCommitNeverStuckWaitingMerge

CONSTANT Mut

VARIABLES
  persistedRuntime,
  persistedAccount,
  persistedNativeId,
  targetRuntime,
  targetAccount,
  targetRunnerChanged,
  hasRefusableOption,
  resumeOutcome,
  handoffInjected,
  aheadCommits,
  changedFilesCount,
  commitError,
  fileListUnavailable,
  receiptReason,
  todoPhase

vars == <<
  persistedRuntime,
  persistedAccount,
  persistedNativeId,
  targetRuntime,
  targetAccount,
  targetRunnerChanged,
  hasRefusableOption,
  resumeOutcome,
  handoffInjected,
  aheadCommits,
  changedFilesCount,
  commitError,
  fileListUnavailable,
  receiptReason,
  todoPhase
>>

Runtimes == {"claude", "codex"}
Accounts == {"acctA", "acctB"}
ResumeOutcomes == {"idle", "native_resumed", "cold_handoff", "cold_lost_history", "stale_native_reused"}
ReceiptReasons == {"none", "no_changes", "has_changes", "commit_failed", "file_list_unavailable"}
TodoPhases == {"building", "waiting_merge", "done"}

TypeOK ==
  /\ persistedRuntime \in Runtimes
  /\ persistedAccount \in Accounts
  /\ persistedNativeId \in {"native1", "none"}
  /\ targetRuntime \in Runtimes
  /\ targetAccount \in Accounts
  /\ targetRunnerChanged \in BOOLEAN
  /\ hasRefusableOption \in BOOLEAN
  /\ resumeOutcome \in ResumeOutcomes
  /\ handoffInjected \in BOOLEAN
  /\ aheadCommits \in {0, 1}
  /\ changedFilesCount \in {0, 1}
  /\ commitError \in BOOLEAN
  /\ fileListUnavailable \in BOOLEAN
  /\ receiptReason \in ReceiptReasons
  /\ todoPhase \in TodoPhases

Init ==
  /\ persistedRuntime = "claude"
  /\ persistedAccount = "acctA"
  /\ persistedNativeId = "native1"
  /\ targetRuntime = "claude"
  /\ targetAccount = "acctA"
  /\ targetRunnerChanged = FALSE
  /\ hasRefusableOption = TRUE
  /\ resumeOutcome = "idle"
  /\ handoffInjected = FALSE
  /\ aheadCommits = 0
  /\ changedFilesCount = 0
  /\ commitError = FALSE
  /\ fileListUnavailable = FALSE
  /\ receiptReason = "none"
  /\ todoPhase = "building"

SameNativeContext ==
  /\ persistedNativeId # "none"
  /\ targetRuntime = persistedRuntime
  /\ targetAccount = persistedAccount
  /\ ~targetRunnerChanged

ResumeSameContext ==
  /\ resumeOutcome = "idle"
  /\ targetRuntime' = persistedRuntime
  /\ targetAccount' = persistedAccount
  /\ targetRunnerChanged' = FALSE
  /\ hasRefusableOption' \in BOOLEAN
  /\ IF Mut = "reopenWithoutStrip" /\ hasRefusableOption'
     THEN /\ resumeOutcome' = "cold_lost_history"
          /\ handoffInjected' = FALSE
     ELSE /\ resumeOutcome' = "native_resumed"
          /\ handoffInjected' = FALSE
  /\ UNCHANGED <<persistedRuntime, persistedAccount, persistedNativeId, aheadCommits, changedFilesCount, commitError, fileListUnavailable, receiptReason, todoPhase>>

ResumeCrossContext ==
  /\ resumeOutcome = "idle"
  /\ \E rt \in Runtimes, acct \in Accounts, rc \in BOOLEAN :
       /\ (rt # persistedRuntime \/ acct # persistedAccount \/ rc)
       /\ targetRuntime' = rt
       /\ targetAccount' = acct
       /\ targetRunnerChanged' = rc
       /\ IF Mut = "crossAccountNativeResume"
          THEN /\ resumeOutcome' = "stale_native_reused"
               /\ handoffInjected' = FALSE
          ELSE /\ resumeOutcome' = "cold_handoff"
               /\ handoffInjected' = TRUE
  /\ UNCHANGED <<persistedRuntime, persistedAccount, persistedNativeId, hasRefusableOption, aheadCommits, changedFilesCount, commitError, fileListUnavailable, receiptReason, todoPhase>>

CompleteTurnWithReceipt ==
  /\ todoPhase = "building"
  /\ \E ahead \in {0, 1}, files \in {0, 1}, cErr \in BOOLEAN, fUnavail \in BOOLEAN :
       /\ ~(files = 1 /\ ahead = 0)
       /\ ~(files = 1 /\ fUnavail)
       /\ aheadCommits' = ahead
       /\ changedFilesCount' = files
       /\ commitError' = cErr
       /\ fileListUnavailable' = fUnavail
       /\ IF cErr THEN
            /\ receiptReason' = "commit_failed"
            /\ todoPhase' = IF ahead > 0 THEN "waiting_merge" ELSE "done"
          ELSE IF fUnavail /\ ahead > 0 THEN
            IF Mut = "swallowFileListUnavailable"
            THEN /\ receiptReason' = "no_changes"
                 /\ todoPhase' = "done"
            ELSE /\ receiptReason' = "file_list_unavailable"
                 /\ todoPhase' = "waiting_merge"
          ELSE IF ahead = 0 THEN
            /\ receiptReason' = "no_changes"
            /\ todoPhase' = "done"
          ELSE IF files = 0 THEN
            IF Mut = "emptyCommitStuckWaitingMerge"
            THEN /\ receiptReason' = "has_changes"
                 /\ todoPhase' = "waiting_merge"
            ELSE /\ receiptReason' = "no_changes"
                 /\ todoPhase' = "done"
          ELSE
            /\ receiptReason' = "has_changes"
            /\ todoPhase' = "waiting_merge"
  /\ UNCHANGED <<persistedRuntime, persistedAccount, persistedNativeId, targetRuntime, targetAccount, targetRunnerChanged, hasRefusableOption, resumeOutcome, handoffInjected>>

Next ==
  \/ ResumeSameContext
  \/ ResumeCrossContext
  \/ CompleteTurnWithReceipt
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

RefusableOptionStrippedOnSameAccountResume ==
  (resumeOutcome # "idle" /\ SameNativeContext) => resumeOutcome = "native_resumed"

CrossAccountResumeUsesHandoffNotStaleNative ==
  (resumeOutcome # "idle" /\ ~SameNativeContext) =>
    (resumeOutcome = "cold_handoff" /\ handoffInjected = TRUE)

EmptyCommitNeverStuckWaitingMerge ==
  (todoPhase # "building" /\ aheadCommits > 0 /\ changedFilesCount = 0 /\ ~commitError /\ ~fileListUnavailable) =>
    (receiptReason = "no_changes" /\ todoPhase = "done")

ProtectedErrorsNeverMarkedNoChanges ==
  (todoPhase # "building" /\ aheadCommits > 0 /\ (commitError \/ fileListUnavailable)) =>
    (receiptReason # "no_changes" /\ todoPhase = "waiting_merge")

====
