---- MODULE FeedbackDelivery ----
EXTENDS Naturals, FiniteSets
\* Feedback delivery across the server outbox -> reportId receipt DO -> fingerprint
\* aggregation DO -> GitHub issues boundary.
\*
\* Sibling reports r1 and r2 share fingerprint f1; sibling report r3 uses fingerprint f2.
\* - Level 1 (per reportId) stores a durable receipt after Level 2 acknowledges.
\* - Level 2 (per fingerprint) stores the aggregate row and `seen:<reportId>` marker
\*   in ONE atomic storage.put batch inside blockConcurrencyWhile.
\* - A crash/timeout can drop a response after Level 2 committed but before Level 1
\*   persisted its receipt, forcing the outbox to retry with the same reportId.
\*
\* MaxSteps bounds total steps so executions terminate in a stutter state.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "skipReportDedup"      Level-2 `seen:<reportId>` check is ignored on retry, so
\*                          count increments a second time for the same report
\*                          (breaks CountMatchesProcessed)
\*   "skipFingerprintLock"  blockConcurrencyWhile lock on Level 2 is skipped so
\*                          sibling reports on f1 both read fpIssue as absent and
\*                          both create GitHub issues (breaks SingleIssuePerFingerprint)
\*   "receiptBeforeCommit"  Level 1 persists a receipt without requiring Level 2
\*                          to have committed `seen:<reportId>` (breaks ReceiptImpliesProcessed)

CONSTANT Mut

MaxSteps == 12
Reports == {"r1", "r2", "r3"}
Fingerprints == {"f1", "f2"}
FpOf == [r \in Reports |-> IF r = "r3" THEN "f2" ELSE "f1"]

VARIABLES
  receipts,
  inReport,
  inFp,
  observed,
  seenInFp,
  fpIssue,
  ghIssues,
  processed,
  cnt,
  steps

vars == <<receipts, inReport, inFp, observed, seenInFp, fpIssue, ghIssues, processed, cnt, steps>>

TypeOK ==
  /\ receipts \subseteq Reports
  /\ inReport \subseteq Reports
  /\ inFp \subseteq Reports
  /\ observed \in [Reports -> BOOLEAN]
  /\ seenInFp \subseteq Reports
  /\ fpIssue \subseteq Fingerprints
  /\ ghIssues \in [Fingerprints -> 0..3]
  /\ processed \subseteq Reports
  /\ cnt \in [Fingerprints -> 0..3]
  /\ steps \in 0..MaxSteps

SingleIssuePerFingerprint ==
  \A f \in Fingerprints : ghIssues[f] <= 1

CountMatchesProcessed ==
  \A f \in Fingerprints :
    cnt[f] = Cardinality({r \in Reports : FpOf[r] = f /\ r \in processed})

ReceiptImpliesProcessed ==
  receipts \subseteq processed

Init ==
  /\ receipts = {}
  /\ inReport = {}
  /\ inFp = {}
  /\ observed = [r \in Reports |-> FALSE]
  /\ seenInFp = {}
  /\ fpIssue = {}
  /\ ghIssues = [f \in Fingerprints |-> 0]
  /\ processed = {}
  /\ cnt = [f \in Fingerprints |-> 0]
  /\ steps = 0

BeginReport(r) ==
  /\ steps < MaxSteps
  /\ r \in Reports
  /\ r \notin receipts
  /\ r \notin inReport
  /\ inReport' = inReport \cup {r}
  /\ UNCHANGED <<receipts, inFp, observed, seenInFp, fpIssue, ghIssues, processed, cnt>>
  /\ steps' = steps + 1

ReplayReceipt(r) ==
  /\ steps < MaxSteps
  /\ r \in receipts
  /\ r \notin inReport
  /\ inReport' = inReport \cup {r}
  /\ UNCHANGED <<receipts, inFp, observed, seenInFp, fpIssue, ghIssues, processed, cnt>>
  /\ steps' = steps + 1

DeliverFromReceipt(r) ==
  /\ steps < MaxSteps
  /\ r \in inReport
  /\ r \in receipts
  /\ inReport' = inReport \ {r}
  /\ UNCHANGED <<receipts, inFp, observed, seenInFp, fpIssue, ghIssues, processed, cnt>>
  /\ steps' = steps + 1

EnterFp(r) ==
  /\ steps < MaxSteps
  /\ r \in inReport
  /\ r \notin inFp
  /\ (Mut = "skipFingerprintLock" \/ inFp = {})
  /\ inFp' = inFp \cup {r}
  /\ observed' = [observed EXCEPT ![r] = (FpOf[r] \in fpIssue)]
  /\ UNCHANGED <<receipts, inReport, seenInFp, fpIssue, ghIssues, processed, cnt, steps>>

FinishDuplicateInFp(r) ==
  /\ steps < MaxSteps
  /\ r \in inFp
  /\ r \in seenInFp
  /\ Mut # "skipReportDedup"
  /\ inFp' = inFp \ {r}
  /\ receipts' = receipts \cup {r}
  /\ UNCHANGED <<inReport, observed, seenInFp, fpIssue, ghIssues, processed, cnt>>
  /\ steps' = steps + 1

CommitAggregate(r) ==
  /\ steps < MaxSteps
  /\ r \in inFp
  /\ (r \notin seenInFp \/ Mut = "skipReportDedup")
  /\ ghIssues' = IF observed[r]
                    THEN ghIssues
                    ELSE [ghIssues EXCEPT ![FpOf[r]] = @ + 1]
  /\ fpIssue' = fpIssue \cup {FpOf[r]}
  /\ cnt' = [cnt EXCEPT ![FpOf[r]] = @ + 1]
  /\ processed' = processed \cup {r}
  /\ seenInFp' = seenInFp \cup {r}
  /\ inFp' = inFp \ {r}
  /\ UNCHANGED <<receipts, inReport, observed>>
  /\ steps' = steps + 1

FinishLevel1(r) ==
  /\ steps < MaxSteps
  /\ r \in inReport
  /\ r \notin inFp
  /\ (r \in seenInFp \/ Mut = "receiptBeforeCommit")
  /\ receipts' = receipts \cup {r}
  /\ inReport' = inReport \ {r}
  /\ UNCHANGED <<inFp, observed, seenInFp, fpIssue, ghIssues, processed, cnt>>
  /\ steps' = steps + 1

CrashBeforeReceipt(r) ==
  /\ steps < MaxSteps
  /\ r \in inReport
  /\ r \notin inFp
  /\ r \notin receipts
  /\ inReport' = inReport \ {r}
  /\ UNCHANGED <<receipts, inFp, observed, seenInFp, fpIssue, ghIssues, processed, cnt>>
  /\ steps' = steps + 1

Next ==
  \/ \E r \in Reports : BeginReport(r)
  \/ \E r \in Reports : ReplayReceipt(r)
  \/ \E r \in Reports : DeliverFromReceipt(r)
  \/ \E r \in Reports : EnterFp(r)
  \/ \E r \in Reports : FinishDuplicateInFp(r)
  \/ \E r \in Reports : CommitAggregate(r)
  \/ \E r \in Reports : FinishLevel1(r)
  \/ \E r \in Reports : CrashBeforeReceipt(r)
  \/ (steps = MaxSteps /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

====
