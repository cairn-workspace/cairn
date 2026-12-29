---- MODULE ClientErrorReportSpool ----
\* Formal safety model for 2A client error self-reporting (#8008):
\*   apps/nsh/src/lib/client-error-report.ts
\*   docs/architecture/09-clients-realtime-and-local-first.md
\*
\* Each action models one serialized coordinator job (per-reporter promise
\* chain) whose read-merge-write block contains no intervening `await` between
\* kv.getItem resolution and kv.setItem issue, so it is atomic on the JS event
\* loop; transient send failures leave spool unchanged (never re-insert).
\* Two sibling entities model two open desktop windows.
\* `Mut` selects "none" or a negative control breaking one named invariant:
\*   skipDedup      ignores cooldown and in-spool dedup-key checks
\*   overflowSpool  skips spool capacity eviction, exceeding MaxSpool
\*   retryRejected422 re-inserts a 422-rejected item into the auto spool

EXTENDS FiniteSets, Integers

CONSTANTS Mut

Keys == {"k1", "k2", "k3"}
Rids == {"r1", "r2", "r3", "r4"}
Entities == {"w1", "w2"}
MaxSpool == 2

VARIABLES
  enabled,
  spool,
  recent,
  usedRids,
  rejectedEntries,
  manualRetries

vars == <<enabled, spool, recent, usedRids, rejectedEntries, manualRetries>>

Init ==
  /\ enabled = TRUE
  /\ spool = {}
  /\ recent = {}
  /\ usedRids = {}
  /\ rejectedEntries = {}
  /\ manualRetries = 0

HasKey(k) == \E s \in spool : s.key = k
CanMint == Cardinality(usedRids) < Cardinality(Rids)

Trigger(e, k) ==
  /\ e \in Entities
  /\ enabled
  /\ CanMint
  /\ (Mut = "skipDedup" \/ (k \notin recent /\ ~HasKey(k)))
  /\ \E r \in Rids \ usedRids :
       LET s == [rid |-> r, key |-> k] IN
       /\ usedRids' = usedRids \cup {r}
       /\ recent' = recent \cup {k}
       /\ IF Mut = "overflowSpool"
          THEN spool' = spool \cup {s}
          ELSE IF Cardinality(spool) < MaxSpool
               THEN spool' = spool \cup {s}
               ELSE \E victim \in spool : spool' = (spool \ {victim}) \cup {s}
       /\ UNCHANGED <<enabled, rejectedEntries, manualRetries>>

DeliverAccepted(s) ==
  /\ s \in spool
  /\ spool' = spool \ {s}
  /\ UNCHANGED <<enabled, recent, usedRids, rejectedEntries, manualRetries>>

Deliver422(s) ==
  /\ s \in spool
  /\ spool' = spool \ {s}
  /\ rejectedEntries' = rejectedEntries \cup {s}
  /\ UNCHANGED <<enabled, recent, usedRids, manualRetries>>

ManualRetryResolved(s) ==
  /\ s \in rejectedEntries
  /\ rejectedEntries' = rejectedEntries \ {s}
  /\ UNCHANGED <<enabled, spool, recent, usedRids, manualRetries>>

ManualRetryFailsTransiently(s) ==
  /\ s \in rejectedEntries
  /\ manualRetries < Cardinality(Rids) * 2
  /\ manualRetries' = manualRetries + 1
  /\ UNCHANGED <<enabled, spool, recent, usedRids, rejectedEntries>>

SetEnabledAction ==
  /\ \E on \in {TRUE, FALSE} :
       /\ enabled' = on
       /\ IF on THEN spool' = spool ELSE spool' = {}
  /\ UNCHANGED <<recent, usedRids, rejectedEntries, manualRetries>>

TickCooldown ==
  /\ recent # {}
  /\ recent' = {}
  /\ UNCHANGED <<enabled, spool, usedRids, rejectedEntries, manualRetries>>

RetryRejectedInAutoSpool ==
  /\ Mut = "retryRejected422"
  /\ rejectedEntries # {}
  /\ \E victim \in rejectedEntries :
       IF Cardinality(spool) < MaxSpool
       THEN spool' = spool \cup {victim}
       ELSE \E drop \in spool : spool' = (spool \ {drop}) \cup {victim}
  /\ UNCHANGED <<enabled, recent, usedRids, rejectedEntries, manualRetries>>

Next ==
  \/ \E e \in Entities, k \in Keys : Trigger(e, k)
  \/ \E s \in spool : DeliverAccepted(s)
  \/ \E s \in spool : Deliver422(s)
  \/ \E s \in rejectedEntries : ManualRetryResolved(s)
  \/ \E s \in rejectedEntries : ManualRetryFailsTransiently(s)
  \/ SetEnabledAction
  \/ TickCooldown
  \/ RetryRejectedInAutoSpool

Spec == Init /\ [][Next]_vars

SpoolBounded == Cardinality(spool) <= MaxSpool

UniqueDedupKeyInSpool ==
  \A a, b \in spool : a.key = b.key => a = b

NoAutoRetryAfter422 ==
  \A s \in spool : s \notin rejectedEntries

=============================================================================
