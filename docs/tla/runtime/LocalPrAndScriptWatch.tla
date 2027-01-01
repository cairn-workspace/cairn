---- MODULE LocalPrAndScriptWatch ----
EXTENDS Naturals, FiniteSets

(*
 * Models webhook-less 60s PR polling into prSubscription (with checks_passed,
 * durable delivery dedup, head SHA transitions, and maxWakes cap) and the
 * daemon-side script watch lifecycle (raw output isolation and cancel fencing).
 *
 * Mut selects a negative control (baseline: "none"):
 *   - "duplicatePollWake": skips durable delivery dedup and wakes twice for the same (head, checks_passed).
 *   - "exceedMaxWakes": ignores maxWakes cap when dispatching a poll wake.
 *   - "rawOutputLeak": leaks raw stdout/stderr from a non-matching probe into the wake payload.
 *   - "staleScriptWakeAfterCancel": delivers a script watch wake after cancel/replace.
 *)
CONSTANT Mut

Heads == {"h1", "h2", "h3"}
MaxWakes == 2
MaxScriptProbes == 3

VARIABLES
  prHead,
  prCiState,
  prMerged,
  prRouted,
  prWakeCount,
  prEnabled,
  prDuplicateWake,
  prExceededMaxWakes,
  scriptState,
  scriptGeneration,
  activeProbeGen,
  scriptProbes,
  scriptWakeCount,
  rawOutputLeaked,
  staleWakeAfterCancel

vars == <<
  prHead,
  prCiState,
  prMerged,
  prRouted,
  prWakeCount,
  prEnabled,
  prDuplicateWake,
  prExceededMaxWakes,
  scriptState,
  scriptGeneration,
  activeProbeGen,
  scriptProbes,
  scriptWakeCount,
  rawOutputLeaked,
  staleWakeAfterCancel
>>

Init ==
  /\ prHead = "h1"
  /\ prCiState = "running"
  /\ prMerged = FALSE
  /\ prRouted = {}
  /\ prWakeCount = 0
  /\ prEnabled = TRUE
  /\ prDuplicateWake = FALSE
  /\ prExceededMaxWakes = FALSE
  /\ scriptState = "active"
  /\ scriptGeneration = 1
  /\ activeProbeGen = 1
  /\ scriptProbes = 0
  /\ scriptWakeCount = 0
  /\ rawOutputLeaked = FALSE
  /\ staleWakeAfterCancel = FALSE

PushNewHead ==
  /\ prEnabled
  /\ ~prMerged
  /\ prHead \in {"h1", "h2"}
  /\ prHead' = IF prHead = "h1" THEN "h2" ELSE "h3"
  /\ prCiState' = "running"
  /\ UNCHANGED <<prMerged, prRouted, prWakeCount, prEnabled, prDuplicateWake, prExceededMaxWakes,
                 scriptState, scriptGeneration, activeProbeGen, scriptProbes, scriptWakeCount,
                 rawOutputLeaked, staleWakeAfterCancel>>

ChecksFinishPassed ==
  /\ prEnabled
  /\ ~prMerged
  /\ prCiState = "running"
  /\ prCiState' = "passed"
  /\ UNCHANGED <<prHead, prMerged, prRouted, prWakeCount, prEnabled, prDuplicateWake, prExceededMaxWakes,
                 scriptState, scriptGeneration, activeProbeGen, scriptProbes, scriptWakeCount,
                 rawOutputLeaked, staleWakeAfterCancel>>

PollChecksPassed ==
  /\ prEnabled
  /\ ~prMerged
  /\ prCiState = "passed"
  /\ LET key == <<prHead, "checks_passed">>
         already == key \in prRouted
     IN /\ (~already \/ Mut = "duplicatePollWake")
        /\ (prWakeCount < MaxWakes \/ (Mut = "exceedMaxWakes" /\ prWakeCount <= MaxWakes))
        /\ prRouted' = prRouted \cup {key}
        /\ prWakeCount' = prWakeCount + 1
        /\ prDuplicateWake' = (prDuplicateWake \/ already)
        /\ prExceededMaxWakes' = (prExceededMaxWakes \/ prWakeCount >= MaxWakes)
        /\ prEnabled' = (prWakeCount + 1 < MaxWakes \/ Mut = "exceedMaxWakes")
  /\ UNCHANGED <<prHead, prCiState, prMerged,
                 scriptState, scriptGeneration, activeProbeGen, scriptProbes, scriptWakeCount,
                 rawOutputLeaked, staleWakeAfterCancel>>

MergeAndPoll ==
  /\ prEnabled
  /\ ~prMerged
  /\ prMerged' = TRUE
  /\ prEnabled' = FALSE
  /\ prRouted' = prRouted \cup {<<prHead, "merged">>}
  /\ prWakeCount' = prWakeCount + 1
  /\ UNCHANGED <<prHead, prCiState, prDuplicateWake, prExceededMaxWakes,
                 scriptState, scriptGeneration, activeProbeGen, scriptProbes, scriptWakeCount,
                 rawOutputLeaked, staleWakeAfterCancel>>

ScriptProbeMiss ==
  /\ scriptState = "active"
  /\ scriptProbes < MaxScriptProbes
  /\ scriptProbes' = scriptProbes + 1
  /\ rawOutputLeaked' = (rawOutputLeaked \/ Mut = "rawOutputLeak")
  /\ UNCHANGED <<prHead, prCiState, prMerged, prRouted, prWakeCount, prEnabled,
                 prDuplicateWake, prExceededMaxWakes, scriptState, scriptGeneration,
                 activeProbeGen, scriptWakeCount, staleWakeAfterCancel>>

ScriptCancel ==
  /\ scriptState = "active"
  /\ scriptState' = "cancelled"
  /\ scriptGeneration' = scriptGeneration + 1
  /\ UNCHANGED <<prHead, prCiState, prMerged, prRouted, prWakeCount, prEnabled,
                 prDuplicateWake, prExceededMaxWakes, activeProbeGen, scriptProbes,
                 scriptWakeCount, rawOutputLeaked, staleWakeAfterCancel>>

ScriptProbeMatchDeliver ==
  /\ activeProbeGen <= scriptGeneration
  /\ scriptWakeCount = 0
  /\ (scriptState = "active" \/ Mut = "staleScriptWakeAfterCancel")
  /\ (activeProbeGen = scriptGeneration \/ Mut = "staleScriptWakeAfterCancel")
  /\ scriptState' = IF scriptState = "active" THEN "matched" ELSE scriptState
  /\ scriptWakeCount' = scriptWakeCount + 1
  /\ staleWakeAfterCancel' = (staleWakeAfterCancel \/ scriptState = "cancelled" \/ activeProbeGen /= scriptGeneration)
  /\ UNCHANGED <<prHead, prCiState, prMerged, prRouted, prWakeCount, prEnabled,
                 prDuplicateWake, prExceededMaxWakes, scriptGeneration, activeProbeGen,
                 scriptProbes, rawOutputLeaked>>

ScriptTimeout ==
  /\ scriptState = "active"
  /\ scriptState' = "timedOut"
  /\ scriptWakeCount' = scriptWakeCount + 1
  /\ UNCHANGED <<prHead, prCiState, prMerged, prRouted, prWakeCount, prEnabled,
                 prDuplicateWake, prExceededMaxWakes, scriptGeneration, activeProbeGen,
                 scriptProbes, rawOutputLeaked, staleWakeAfterCancel>>

Next ==
  \/ PushNewHead
  \/ ChecksFinishPassed
  \/ PollChecksPassed
  \/ MergeAndPoll
  \/ ScriptProbeMiss
  \/ ScriptCancel
  \/ ScriptProbeMatchDeliver
  \/ ScriptTimeout

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ prHead \in Heads
  /\ prCiState \in {"running", "passed"}
  /\ prMerged \in BOOLEAN
  /\ prWakeCount \in 0..(MaxWakes + 2)
  /\ prEnabled \in BOOLEAN
  /\ scriptState \in {"active", "matched", "timedOut", "cancelled"}
  /\ scriptGeneration \in 1..2
  /\ activeProbeGen \in 1..2
  /\ scriptProbes \in 0..MaxScriptProbes
  /\ scriptWakeCount \in 0..2

NoDuplicatePollWake == ~prDuplicateWake
WithinMaxWakes == ~prExceededMaxWakes
NoRawOutputLeak == ~rawOutputLeaked
NoStaleScriptWake == ~staleWakeAfterCancel
====
