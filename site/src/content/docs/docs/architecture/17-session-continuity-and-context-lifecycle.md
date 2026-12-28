---
title: "17. Session Continuity, Context Lifecycle & Handoff"
description: "Cairn governs how Coordinator, Worker, Helper, and SideChat sessions retain context across idle gaps, context-window growth, account or model switches, runne..."
---

Cairn governs how Coordinator, Worker, Helper, and SideChat sessions retain context across idle gaps, context-window growth, account or model switches, runner moves, and native session invalidation. This contract prevents silent blank cold starts, fabricated stop reasons, blind history truncation, and destructive cleanup of session storage after zero-diff turns.

## Four Orthogonal Planes

Keep thread identity, native execution context, task delivery, and storage retention separate. Coupling any two planes turns a routine turn boundary or empty diff into context loss.

```mermaid
flowchart LR
  Identity["1. Thread Identity (session.id / chief_thread.id + runEpoch)"] --> ControlPlane["Control Plane SQLite"]
  Context["2. Native Context (nativeSessionId + machineId/runtime/accountId)"] --> Harness["Harness Storage & Lineage"]
  Delivery["3. Task & Code Delivery (Todo.phase / todo.mode + GitReceipt)"] --> Receipt["Runner Net Tree Diff"]
  Retention["4. Storage Retention (Ephemeral Worktree vs Durable Session Store)"] --> Disk["TTL & Archive Lifecycle"]
```

| Plane | Sole Authoritative Owner | Governs | Must Not Govern |
| --- | --- | --- | --- |
| Thread Identity | Control-plane SQLite (`session`, `chief_thread`) | Logical conversation ID and monotonic `runEpoch` | Whether native model history is still valid |
| Native Execution Context | Control-plane lineage store backed by harness storage | `nativeSessionId` bound to `(machineId, runtime, accountId)` | Whether code changes need merging |
| Task & Code Delivery | `Todo.phase` / `todo.mode` (`#7818`) and Runner `GitReceipt` | Completion ownership and whether a deliverable diff exists (`hasDeliverableDiff`, `diffEvidenceStatus`) | Whether durable native session state may be deleted |
| Workspace & Storage Retention | Daemon reclaim policy (`workspace-reclaim.ts`) | Clean git worktree LRU eviction vs durable native session directory retention | Closing a logical conversation or erasing history |

**Zero-diff invariant**: A turn with no deliverable tree diff means there is nothing to merge; it never authorizes deleting durable native session directories (such as Pi agent directories), checkpoints, or append-only streams. Ephemeral clean worktrees may be reclaimed under disk pressure and recreated later, while durable session storage survives until explicit archive, delete, or long TTL expiration.

## Four-Level Continuity Ladder

Every follow-up, wake, or switch enters one deterministic ladder from cheapest preservation to explicit recovery.

```mermaid
flowchart TD
  Start["Next Turn / Follow-Up / Switch"] --> SameCtx{"Same machineId, runtime, accountId and valid nativeSessionId?"}
  SameCtx -->|Yes| L0["Level 0: Direct Native Resume (openOarRuntimeSession)"]
  L0 --> ReopenOk{"Resume succeeded?"}
  ReopenOk -->|Yes| Watermark{"Context near headroom?"}
  Watermark -->|No| Direct["Send only follow-up or minimal directive (no full brief)"]
  Watermark -->|Yes| CanCompact{"manualCompaction supported?"}
  CanCompact -->|Yes| L1["Level 1: In-Place Native Compaction (same nativeSessionId)"]
  L1 --> Direct
  CanCompact -->|No| L2["Level 2: Planned Rotation (Summarizer produces ContinuationCheckpoint)"]
  SameCtx -->|No| Intentional{"Planned switch or rotation?"}
  Intentional -->|Yes| L2
  ReopenOk -->|No: explicit invalidation| L3["Level 3: emit resume_invalidated(reason, gitSummary)"]
  Intentional -->|No: missing or isolated handle| L3
  L3 --> Pipeline["Single Server Checkpoint Recovery Pipeline"]
  L2 --> Fresh["Fresh native session with checkpoint + latest follow-up"]
  Pipeline --> Fresh
```

1. **Level 0 — Direct Native Resume**: When `(machineId, runtime, accountId)` matches and a `nativeSessionId` exists, route both cold open and reopen through one seam (`openOarRuntimeSession`) so refusable optional flags (such as `endTurnProcessesOnAbort`) are stripped identically. Attempt native resume regardless of persisted snapshot phase (`disposed`, `warm_idle`, or `active`). When `resumeDisposition` is `direct-resumed`, send only the owner follow-up or a minimal continuation directive; never re-inject a redundant full handoff brief.
2. **Level 1 — In-Place Native Compaction**: When context approaches window headroom on a harness with `manualCompaction: supported` (`claude`, `codex`, `pi`), compact in place inside the same `nativeSessionId` and continue without rotating sessions.
3. **Level 2 — Planned Session Rotation (Checkpoint Handoff)**: On intentional boundaries—model or runtime switches, cross-machine moves, background idle compaction, or harnesses without `manualCompaction` (such as Antigravity) crossing size thresholds—separate **Summarizer** from **Executor**. Generate a persisted structured `ContinuationCheckpoint` on a healthy summary or target account (never an exhausted source account), then open the fresh session with `resumePolicy: 'fresh_with_checkpoint'` carrying the clean checkpoint plus the latest user follow-up.
4. **Level 3 — Explicit Invalidation Recovery**: When native context is physically unavailable (`SessionNotFound`, `ResumeCwdError`, history-only errors, cross-account isolation, expired handles, or quota failover without reusable context), Runners running under `resumePolicy: 'resume_or_report'` emit `resume_invalidated(reason, gitSummary)` instead of performing a silent blank cold fallback. The control plane converges every invalidation into the single checkpoint recovery pipeline fed by the append-only stream and runner-reported git summary.

## Single Source of Truth (SSOT) Ownership Matrix

| Domain Fact | Sole Authoritative Owner | Derived Cache (Reconstructible) | Prohibited Anti-Pattern |
| --- | --- | --- | --- |
| Transcript & stream events | SQLite `chief_message` (Coordinator) and `OarStreamStore` JSONL (Worker) | In-memory tail projections | Slicing raw unmerged streaming chunks or storing mutable control state in `.meta.json` |
| Native session lineage `(machineId, runtime, accountId, nativeSessionId)` | Control-plane DB (`session` and lineage store) | Runner `WorkerPersistedState` local reattach cache | Three-way divergent state where a daemon guesses or reuses cross-account handles |
| Deliverable code changes & git state | Runner `apps/daemon/src/oar-git-receipt/` (`netTreeDiff`, `hasDeliverableDiff`, `diffEvidenceStatus`) | Server-cached receipt fields | Server executing local `git` on runner workspaces (`oar-handoff-facts.ts`) or duplicating zero-file checks across four server modules |
| Continuation checkpoints | Persisted structured checkpoint records (`compaction` marker / worker checkpoint) | Deterministic structural fallback when no summarizer responds | Re-synthesizing ad hoc prose from regexes or overwriting queued follow-ups on epoch restart |
| Task completion vs turn end | `Todo.phase` + `todo.mode` vs `OarSessionStatus` | UI status badges and recaps | Coupling `ENDED_PHASES` worktree reclamation to deletion of native session directories |

## Truthfulness & Typed Handoff Contract

Every handoff carries an explicit typed `HandoffReason` value:

```ts
type HandoffReason =
  | 'owner_followup'
  | 'quota_exhausted'
  | 'model_mismatch'
  | 'account_switch'
  | 'model_switch'
  | 'runner_changed'
  | 'runtime_changed'
  | 'context_compaction'
  | 'session_invalidated';
```

Apply five rules to every handoff and resume boundary:

1. **Reason-driven prose**: Render headers and continuation directives strictly from `HandoffReason`. Never reuse HTTP 429 quota copy for `model_mismatch`, `owner_followup`, or `warm_idle` sibling moves.
2. **Epoch-scoped error evidence**: Pull error lines exclusively from the failing `runEpoch`. Never scan backward for an unrelated older `error` record and present it as the current stop cause.
3. **Honest unknowns**: Emit explicit `unavailable` or `unknown` markers with the concrete reason instead of synthetic defaults (`Not verified yet`, fabricated throttling lines, or locale-hardcoded prose).
4. **Follow-up preservation**: Keep queued owner follow-ups alongside checkpoint context across epoch restarts; never drop either the checkpoint or the follow-up.
5. **Fail-closed open/resume classification**: Only explicit handle-invalidation errors qualify for Level 3 invalidation recovery. `UnsupportedOptionError`, authentication failures, config errors, and unclassified errors surface directly rather than triggering cold-open replacement.

## Context Budgeting & Lossless Drill-Down Contract

Separate **Protocol/Input Validation Caps** (rejecting oversized client inputs with HTTP 400 or schema errors, such as titles, URLs, or secret lengths) from **Context Projection Budgets** (bounded views over durable transcripts, tool outputs, memory files, or CI logs).

Every Context Projection Budget obeys four invariants:

1. **Normalize before windowing**: Merge adjacent streaming assistant chunks before counting records or slicing windows. Never run `.slice(-N)` against raw JSONL frames.
2. **Declare truncation explicitly**: Emit `truncated: true` alongside the omitted count or range (matching SideChat `/btw` `contextTruncated` and `mcp-result-gate.ts`). Never silently drop context such as `MEMORY.md` prefix reads or incremental shadow turns.
3. **Attach real drill-down pointers**: Name an executable retrieval path in every omission marker (`read_history`, `inspect_task`, or `query_result(resultId)` via the 8 KB MCP result gate). Never emit dead placeholders such as `goal clipped`.
4. **Retain the diagnostic end**: Keep the tail (or head plus tail) for CI logs, error stacks, worker close journals, and subagent reports where root causes and final conclusions appear.

## Prompt-Cache Economics & Harness Capability Matrix

Capabilities below reflect `@botiverse/oar` declarations verified in `packages/oar-runtime`:

| Harness | Native Resume | `manualCompaction` | `contextUsage` | `sideQuestion` | Same-Machine Shared History |
| --- | --- | --- | --- | --- | --- |
| `claude` | Yes | `supported` (`activeTurn: 'reject'`) | `tokens`, `contextWindow` | Yes | `_shared/projects` symlink |
| `codex` | Yes | `supported` (`activeTurn: 'reject'`) | `tokens`, `contextWindow` | No | `_shared/sessions` symlink |
| `pi` | Yes | `supported` (`activeTurn: 'reject'`) | `tokens`, `contextWindow` | No | Per-session agent dir (must survive worktree reclaim) |
| `antigravity` | Yes | `unsupported` (no verified completion contract) | `tokens`, `contextWindow` | No | `_shared/conversations` symlink |
| Generic ACP | Adapter-dependent | `unsupported` (`ACP_MANUAL_COMPACTION`) | Adapter-dependent | No | Adapter-dependent |

Cache-aware continuity rules:

1. **Zero brief injection on direct resume**: `direct-resumed` epochs already carry the full native transcript; re-injecting a handoff brief wastes uncached prompt tokens.
2. **Do not compact solely on account switch**: Switching OAuth accounts invalidates provider-scoped prompt caches, so running an extra compaction turn on every switch pays an uncached summary turn and discards detail. On harnesses without `manualCompaction` (such as Antigravity with a `500K` fallback window), use size-aware hysteresis (`#7846`):
   - Below `250K` tokens with native resume available: `resume_direct`.
   - From `250K` up to `min(340K, floor(0.68 * contextWindow))` (preserving output reserve headroom) with native resume available: `resume_then_idle_compact`.
   - At or above `340K` tokens, or when native resume is unavailable above threshold: `compact_handoff` on a healthy target account before opening the new native session.
3. **Never summarize on an exhausted source**: Compaction summaries run only on a healthy target account or configured summary route, never on the source account whose HTTP 429 or auth error triggered the switch.
4. **Keep SideChat cache-safe**: `/btw` stays non-persisted and leaves the main transcript prefix unchanged (`persisted: false`, `cacheSafe: true`).

## Prior Art & Single-Path Convergence Roadmap

| Dimension | Claude Code | Codex | Amp | Paseo | Orca | Cairn Target |
| --- | --- | --- | --- | --- | --- | --- |
| Native resume | `--resume` | `thread/resume` | Thread resume | Daemon-held session | Managed CLI session | Single option-stripping `openOarRuntimeSession` seam |
| Context compaction | In-place `/compact` | In-place `thread/compact/start` | Handoff / sub-thread | Provider-dependent | Manual / fresh | Level 1 in-place where supported; Level 2 checkpoint elsewhere |
| Account / runner rollover | Manual | Manual | Model routing | Quota relay | Priority-order isolated homes | Same-machine shared history + cache-aware hysteresis + typed handoff |
| Invalidation recovery | Error / manual restart | Error / manual restart | New thread link | Relay reconnect | Fresh session | Explicit `resume_invalidated` handshake -> single checkpoint pipeline |

Existing fragmented paths on `main` converge as follows:

| Current Fragmented Path | Issue Today | Target Single Path |
| --- | --- | --- |
| Coordinator cold handoff & compaction (`oar-coordinator-supervisor/prompts.ts`, `compaction.ts`, `compaction-summary.ts`) | Uses its own cutoff constants, drops `handoff_memo` system rows, falls back to keyword regex prose | Shared `ContinuationCheckpoint` schema + `HandoffReason` + Coordinator transcript adapter |
| Thread `/handoff` memo (`thread-handoff.ts`) | English-only regex extraction; emits `'Not verified yet'` on misses | Same checkpoint schema with honest `unavailable` markers |
| Worker manual 429 handoff (`oar-session-handoff.ts`, `oar-handoff-facts.ts`) | Server runs local `git diff --stat` in `oar-handoff-facts.ts`; dead `targetAccountId` parameter | Single worker handoff plan builder consuming runner `GitReceipt` summary |
| Worker auto-switch brief (`automatic-account-switch.ts`) | Routes `model_mismatch` and `warm_idle` siblings into 429 brief; drops brief when queued follow-up exists (`#7846`) | Unified worker handoff plan with `resumeDisposition` (`direct-resumed` skips full brief) |
| Worker open/reopen fallback (`adapter-helpers.ts`, `adapter-lifecycle-open.ts`) | Catch-all `unknown` errors still default to `recoverableByColdOpen: true` and cold-open silently instead of reporting invalidation | Single `openOarRuntimeSession` seam (landed in `#7829`) + fail-closed classifier + `resume_invalidated` |
| Delivery vs reclaim (`worker-todo-sync-lifecycle.ts`, `workspace-reclaim.ts`) | `ENDED_PHASES` deletes Pi agent directories after zero-diff turns (`#7818`) | Runner `hasDeliverableDiff` + `diffEvidenceStatus` decoupled from native session retention |
| Scattered truncation helpers (`cold-slim.ts`, `pr-autofix.ts`, `subagent.ts`, `memory-journal.ts`, `agent-browser.ts`) | Unpointed head/tail slices or silent prefix truncation | Shared budget projection helper with explicit `truncated`, real pointers, and tail preservation |

Coordination status across issues: `#7815` (`#7829`) landed reopen option stripping, `(runtime, accountId)` mismatch guards, `WorkerResumeAndEmptyCommit.tla`, and zero-file commit settlement; `#7818` tracks completion ownership (`todo.mode` + `complete_task`), and `#7846` tracks unified account-switch handoff, `resumeDisposition`, and Antigravity `500K` compaction thresholds.

## Enforcement on the Correction Ladder

| Rung | Guardrail | Concrete Check / Target |
| --- | --- | --- |
| 1. Codebase types & seams | Make illegal states unrepresentable | Typed `HandoffReason`, `ResumePolicy`, `ResumeDisposition`, `DiffEvidenceStatus`; single open/reopen seam; shared chunk-merge and drill-down budget helpers |
| 2. CI static gates | Block regressions before merge | Ban server-side `git` exec on runner workspaces; ban default-true `recoverableByColdOpen` catch-all; ban raw stream `.slice(-N)`; enforce `arch-doc-sync-gate.mjs` and `sync-site-architecture.mjs --check` |
| 3. Layer 1 TLA+ & `Mut` negative controls | Prove interleaving invariants | Existing: `OarFollowupLifecycle.tla`, `AccountPoolRotation.tla`, `CoordinatorAccountAndMergeWake.tla`, `WorkerResumeAndEmptyCommit.tla` (`reopenWithoutStrip`, `crossAccountNativeResume`, `emptyCommitStuckWaitingMerge`). Target specs for worker continuity, switch compaction, and completion ownership with negative controls: `silentColdFallback`, `summarizeOnExhausted`, `fullBriefOnDirectResume`, `reclaimDeletesNativeSessionStore`, `fabricatedHandoffReason` |
| 4. Layer 2/3 verification | Prove real runtime behavior | `red-on-parent` regression tests, deterministic seeded property tests for budget/threshold monotonicity and chunk-merge invariance, multi-entity sibling isolation tests, isolated live CLI runs |

## Related Documents

- [02. Coordinator, Tasks & Helper Orchestration](/docs/architecture/02-coordinator-and-tasks/)
- [03. Merge Queue & Delivery Pipeline](/docs/architecture/03-merge-queue-and-delivery/)
- [04. Daemon Runners & Worktree Workspaces](/docs/architecture/04-daemon-runners-and-workspaces/)
- [05. OAR Runtime & Harness Boundary](/docs/architecture/05-oar-runtime-and-harnesses/)
- [06. Models, Accounts, Quota & Routing](/docs/architecture/06-models-accounts-and-routing/)
- [13. Failure Modes, Recovery & FMEA Matrix](/docs/architecture/13-failure-modes-and-fmea/)
- [14. Domain Events & State Transition Catalog](/docs/architecture/14-domain-events-and-state-catalog/)
- [3-Layer Verification Loop](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/verification-3-layer.md)
- [Account Routing & Quota Playbook](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/account-routing-playbook.md)
