# 02. Coordinator, Tasks & Helper Orchestration

Cairn models work around one persistent Coordinator (`chief`) that plans, splits, dispatches, and summarizes work for one owner. Each concrete unit of execution becomes a `todo` whose active run maps to one Worker session (`conversationId`), one git branch, and one worktree.

## Orchestration Flow

```mermaid
sequenceDiagram
  participant O as Owner
  participant C as Coordinator
  participant D as Dispatcher
  participant R as Runner
  participant H as Helper (depth 1)

  O->>C: Ask for a feature or fix
  C->>D: dispatch_task (project, prompt, machine preference)
  D->>R: Push worker session start via machine-wake-hub
  R->>R: Prepare worktree + run harness turn
  R->>H: Optional spawn_helper (shared or isolated)
  H-->>R: Result returned within worker runEpoch
  R-->>D: Stream events, deliverables, and git receipt
  D->>C: Coalesced wake event (oar-worker-wake-coalesce)
  C-->>O: reply_to_owner message, owner card, or silent no_action_needed outcome
```

### Event-Turn Owner Delivery

On OAR Coordinator event turns (`worker_completion`, failed wakes, hand-back wakes, and automation wakes), owner-visible delivery is an explicit persisted tool outcome rather than assistant text filtered for `<noop/>`:

- `reply_to_owner({ text, dedupeKey? })` delivers one owner-visible message and claims `dedupeKey` in SQLite (`coordinator_turn_outcome`) so retries, concurrent calls, and server restarts never deliver the same alert twice. Explicit owner decision cards (`ask_user`, approval proposals) also count as owner delivery.
- `no_action_needed({ reason })` records a typed reason (`nothing_new`, `already_reported`, `silent_steer`, `duplicate_wake`, `routine_noise`) and suppresses owner delivery for that turn without writing sentinel strings into conversation history or search indexes. A turn that crashes or aborts before choosing either tool has outcome `kind = 'none'` and follows fail-closed wake handling, never `<noop/>` text matching.
- Legacy `notify_owner` is retired from the Coordinator MCP surface and its callers use `reply_to_owner`. Non-OAR IM channels and non-OAR schedule classifiers keep `isStrictNoop` handling until they have their own structured dispositions. Helper ACLs never expose either Coordinator delivery tool.

## Task Lifecycle (`Todo.phase`)

The canonical phase enum and semantic groups live in `packages/shared/src/phase.ts`. Board views, completion checks, and workspace reclamation share those exact helpers instead of duplicating phase arrays.

```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> queued
  queued --> planning
  planning --> confirm
  confirm --> building
  queued --> building
  building --> needs_input
  needs_input --> building
  needs_input --> waiting_merge
  building --> waiting_merge
  waiting_merge --> done
  building --> done
  building --> failed
  failed --> queued
  building --> stopped
  todo --> closed
  failed --> closed
  stopped --> closed
  done --> [*]
  closed --> [*]
```

| Shared helper (`packages/shared/src/phase.ts`) | Phases | Used for |
|---|---|---|
| `ENDED_PHASES` / `isEndedPhase` | `done`, `stopped`, `closed` | Workspace reclaim (`apps/server/src/services/machines/machine-workspaces.ts`) and settled checks |
| `TERMINAL_TODO_PHASES` / `isTerminalTodoPhase` | `done`, `stopped`, `closed`, `failed` | Merge queue teardown, stop checks, build lifecycle |
| `NON_RUNNING_COMPACTION_PHASES` | `todo`, `done`, `stopped`, `closed`, `failed` | Compaction gating (`apps/server/src/services/conversations/compaction-state.ts`) |
| `ACTIVE_LINKABLE_PHASES` | `todo`, `queued`, `planning`, `building`, `confirm`, `needs_input` | Linking incoming messages and follow-ups to open work |
| `isSettledTodoPhase` | `done`, `stopped`, `closed`, `failed`, `waiting_merge` | Worker wake sync (`apps/server/src/services/oar/worker-todo-sync-lifecycle.ts`) |

## Core Orchestration Modules

| Domain | Server Modules | Invariant |
|---|---|---|
| Coordinator turns & MCP | `apps/server/src/services/coordinator/coordinator-turns.ts`, `oar-coordinator-mcp.ts`, `oar-coordinator-mcp-dispatch.ts` | Coordinator executes control-plane tools through typed MCP schemas and never bypasses confirmation cards |
| Worker dispatch & sync | `apps/server/src/services/oar/oar-worker-dispatch.ts`, `oar-worker-todo-sync.ts`, `worker-todo-sync-lifecycle.ts` | One active worker session per task (`latestBuildId`); each tick runs `retireSupersededWorkerSessions` (`superseded-session.ts`) |
| Wake coalescing | `apps/server/src/services/oar/oar-worker-wake-coalesce.ts`, `apps/server/src/services/coordinator/wakes.ts` | Bursts of worker updates coalesce into one Coordinator wake instead of thrashing turns |
| Questions & hand-back | `apps/server/src/services/coordinator/coordinator-questions.ts`, `apps/server/src/services/oar/worker-hand-back.ts` | Worker escalations surface as structured cards; `ask_user` decisions route back through `answerChiefQuestion` |
| Retry & parking | `apps/server/src/services/tasks/retry-policy.ts`, `retry-parking.ts`, `stranded-todo-repair.ts` | Follow-ups failing before real work reopen up to `RETRY_STREAK_LIMIT` (deterministic failures once), then wake Coordinator |
| Helper subagents | `apps/server/src/services/oar/hierarchical-workers.ts`, `apps/daemon/src/runtime/oar/helper-crew/mcp-mount.ts` | Depth-1 only; carry parent `runEpoch`; capped by `DEFAULT_MAX_RUNNING_HELPERS` with FIFO queueing; mount role-scoped MCP (`cairn-helper` for `worktree`, `cairn-helper-ro` for `shared` with read-only ACL on both `tools/list` and `tools/call`) reusing the parent Worker stdio pool while excluding `helperTools` and owner-card tools |

## Role-Scoped MCP Access & Two-Tier Tool Loading

- **Server naming topology (Option A)**: Each role mounts one distinct gateway (`cairn-coordinator`, `cairn-worker`, `cairn-helper` for `worktree` Helpers, `cairn-helper-ro` for `shared` Helpers), matched uniformly via `isCairnMcpServerName()` in `packages/shared/src/tool-call.ts`.
- **Two-tier loading (zero Settings UI)**: 100% of Cairn built-in tools across Coordinator, Worker (including `read_mention`, `send_later`, `subscribe_pr`, `watch_url`, `unwatch_url`, `helperTools`, and `machineHostTools`), and Helper are pinned to **L1** (`alwaysLoad: true`); 100% of external Connectors (HTTP and local stdio) are **L2** (`alwaysLoad: false`).
- **Role invariants**: Coordinator receives read-only HTTP Connectors only; Worker receives full read/write HTTP + stdio Connectors; depth-1 Helpers reuse the parent Worker stdio pool without spawning duplicate processes, enforce `readOnly` ACL on both `tools/list` and `tools/call` for `shared` mode, and never inherit `helperTools` or owner-card tools (`ask_user`, `request_approval`, `offer_app`).

## Failure & Recovery Guarantees

- **Superseded sessions**: Reopen and resume paths check `isSupersededWorkerSession` before dispatching so stale workers never overwrite newer runs.
- **Offline runners**: Disconnected runners park active sessions as `parked_offline` and recover in place without incrementing `runEpoch` via `reconcileOarWorkerPresence`.
- **Stranded todos**: `repairStrandedWorkerTodos` reconciles lost status syncs when the underlying OAR session has already settled.
- **Deterministic deletion/archiving**: Archiving or closing a task stops active work, follow-ups, wait timers, and queued merges via `apps/server/src/services/tasks/build-stop.ts`.

## Related Decisions

- [03. Merge Queue & Delivery Pipeline](./03-merge-queue-and-delivery.md)
- [05. OAR Runtime & Harness Boundary](./05-oar-runtime-and-harnesses.md)
