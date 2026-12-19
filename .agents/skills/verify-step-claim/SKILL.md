---
name: verify-step-claim
description: TLA+ model checking (TLC) for step claim, heartbeat, abandoned release, finish report, and stop-on-close when editing claim/lease/sweep/scheduler/daemon loop files in coverage.json.
---

# verify-step-claim

> **Retired (stage 1B-2).** The step-claim surface this model checks was removed
> with the legacy worker/step demolition. The models, configs and evidence stay
> as history; `docs/tla/step-claim/coverage.json` lists what the model used to cover, not live files.

Model: `docs/tla/step-claim/StepClaim.tla` (`docs/tla/step-claim/P*.cfg`, `docs/tla/step-claim/expected.txt`). Sibling `verify-merge-gate` models local/PR landing. Action-to-code correspondence and historical findings live in [correspondence.md](correspondence.md).

## When to run

Run when changing any file listed in [coverage.json](../../../docs/tla/step-claim/coverage.json) or `scheduler.ts` `tick` sweep order (skip for copy-only or log-line edits).

```sh
.claude/skills/verify-step-claim/scripts/run.sh                              # all configs (~tens of min)
.claude/skills/verify-step-claim/scripts/run.sh P1_SingleExecutorPerMachine  # single property
```

Requires Java 11+ and `~/.cache/cairn/tla2tools-1.7.4.jar` (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`; override with `CAIRN_TLA_JAR`, `JAVA`). Exit: `0` matches `expected.txt`; `1` verdict/counterexample changed; `2` tool/model error.

## Properties

- **P1 `SingleExecutorPerMachine`**: at most one `runStep` per step preparing/running on one machine.
- **P2 `OnlyHolderResultApplied`**: server only accepts reports from the current claim holder (except `orphan` crash-replay matching the current claim).
- **P3 `NoClaimAfterClose`**: closed/done tasks are never claimed again.
- **P4 `AcceptedStopReachesWorkers`**: after stop delivery, every running executor on that machine is interrupted.
- **P5 `ArchivedNeverClaimed`**: archived tasks are never claimed (`isNull(todo.archivedAt)`).
- **P6 `ArchivedStopSettles`**: claimed steps of archived tasks only settle as `stopped`.
- **P7 `ArchiveFlagMatchesStep`**: archive flag holds exactly while an archived task's step is claimed.

## Negative controls & triage

Expected-FAIL configs drop one guard each: `P5_ArchivedNeverClaimed__ClaimIgnoresArchive`, `P6_ArchivedStopSettles__ApplyIgnoresArchive`. If an expected-FAIL passes, the model went vacuous.

On unexpected FAIL: walk the counterexample against [correspondence.md](correspondence.md). Real bug -> write up in code terms; model mistake -> fix model and re-run. Never weaken properties or bounds (`2` machines, `1` task/build/step, `MaxClaims = 2`, `MaxPartitions = 1`). Update `docs/tla/step-claim/expected.txt` and `docs/tla/step-claim/coverage.json` (`syncCommit`) once verified against `main`.
