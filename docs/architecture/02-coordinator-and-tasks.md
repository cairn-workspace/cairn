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
  C-->>O: Concise report or ask_user decision card
```

**Task reuse and handoff routing (`dispatch_task` tool description as the single four-state source, cross-referenced in `DEFAULT_COORDINATOR_REANCHOR_NOTE` and `COORDINATOR_PROTOCOL_PROMPT`, `apps/server/src/services/coordinator/oar-coordinator-mcp-dispatch.ts`):** On model-facing prompt and tool-description surfaces (`docs/ops/prompts.md` "Say it once"), each routing rule has one home: `dispatch_task` states the four-state action table once (`unarchived` task with a Worker session, running or finished -> `steer_task` resuming via `followup_resume`; never-started unarchived task -> `dispatch_task` with `todoId`; archived task -> `dispatch_task` with `sourceTodoId`; genuinely independent new deliverable -> bare `dispatch_task` with a distinct title). `steer_task` describes only steering and `followup_resume` semantics; `list_tasks` states its 24-hour resolved window and `includeArchived` / `query` overrides once in its top-level description rather than repeating it in parameter descriptions. `COORDINATOR_PROTOCOL_PROMPT` and `DEFAULT_COORDINATOR_REANCHOR_NOTE` stay free of `list_tasks`/`search_history` (two-tier tool loading keeps on-demand tools discovered via search) and use the same `unarchived` qualifier so "has session" never conflicts with archived tasks.

| Target task state | Reuse / handoff call | Server semantics |
|---|---|---|
| Unarchived with a Worker session (`latestBuildId` set; running or finished `done`/`failed`/`stopped`/`needs_input`/`waiting_merge`) | `steer_task` | Running sessions steer live (`live_steer`); settled non-archived sessions reopen via `reopenSteeredTodo` (`followup_resume`, same `sessionId`, `runEpoch` incremented, no new Todo) |
| Unarchived, never started (`phase = todo`, `latestBuildId = null`) | `dispatch_task({ todoId })` | Starts/updates that exact todo in place (rejects with 409 on `steer_task` because no session exists yet; no new Todo created) |
| Archived (`archivedAt` set) | `list_tasks({ includeArchived: true })` then `dispatch_task({ sourceTodoId })` | Archived targets reject `steer_task` and `dispatch_task({ todoId })`; `sourceTodoId` accepts an archived source and creates a **new linked Todo** inheriting spec segments, briefing, decisions, and attachments (`todoId` and `sourceTodoId`/`supersedesTodoId` are mutually exclusive — passing both returns 400) |
| Genuinely independent new deliverable | Bare `dispatch_task` (distinct `title` per parallel independent deliverable) | Creates a new isolated Todo/Worker; distinct titles avoid 2-minute active-dedup window collisions |

**`list_tasks` visibility contract (`coordinator-task-list.ts`, `oar-coordinator-mcp-query.ts`):** By default `list_tasks` returns non-archived `working` / `needs_input` / `failed` / `up_next` items plus `resolved` items active within 24h (`RECENTLY_RESOLVED_MS`), with `archived: false` on every item. Two explicit caller signals widen history without changing default dashboard size: (1) a non-empty `query` searches non-archived `resolved` items of any age (the 24h cutoff is skipped when `tokens.length > 0`); (2) `includeArchived: true` removes the SQL `isNull(todo.archivedAt)` filter, includes archived rows with `archived: true`, and also lifts the 24h `resolved` cutoff (archived items are typically old completions). Explicit `status` filters still apply on top of these scopes.

## Task Lifecycle (`Todo.phase`)

The canonical phase enum and semantic groups live in `packages/shared/src/phase.ts`. Board views, completion checks, and workspace reclamation share those exact helpers instead of duplicating phase arrays.

```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> queued
  queued --> planning
  planning --> confirm
  confirm --> building
  confirm --> needs_input
  confirm --> waiting_merge
  confirm --> done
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
| `ENDED_PHASES` / `isEndedPhase` | `done`, `stopped`, `closed` | Workspace reclaim (`apps/server/src/machines/machine-workspaces.ts`) and settled checks |
| `TERMINAL_TODO_PHASES` / `isTerminalTodoPhase` | `done`, `stopped`, `closed`, `failed` | Merge queue teardown, stop checks, build lifecycle |
| `NON_RUNNING_COMPACTION_PHASES` | `todo`, `done`, `stopped`, `closed`, `failed` | Compaction gating (`apps/server/src/runtime/conversations/compaction-state.ts`) |
| `ACTIVE_LINKABLE_PHASES` | `todo`, `queued`, `planning`, `building`, `confirm`, `needs_input` | Linking incoming messages and follow-ups to open work |
| `isSettledTodoPhase` | `done`, `stopped`, `closed`, `failed`, `waiting_merge` | Worker wake sync (`apps/server/src/services/oar/worker-todo-sync-lifecycle.ts`) |

## Core Orchestration Modules

| Domain | Server Modules | Invariant |
|---|---|---|
| Coordinator turns & MCP | `apps/server/src/services/coordinator/coordinator-turns.ts`, `oar-coordinator-mcp.ts`, `oar-coordinator-mcp-dispatch.ts`, `turn-outcome.ts`, `communication-tools.ts` | Coordinator executes control-plane tools through typed MCP schemas and never bypasses confirmation cards; closing replies and silence persist to `coordinator_turn_outcome` |
| Worker dispatch & sync | `apps/server/src/services/oar/oar-worker-dispatch.ts`, `oar-worker-todo-sync.ts`, `worker-todo-sync-lifecycle.ts` | One active worker session per task (`latestBuildId`); each tick runs `retireSupersededWorkerSessions` (`superseded-session.ts`) |
| Wake coalescing | `apps/server/src/services/oar/oar-worker-wake-coalesce.ts`, `apps/server/src/services/coordinator/wakes.ts` | Bursts of worker updates coalesce into one Coordinator wake instead of thrashing turns |
| Questions & hand-back | `apps/server/src/services/coordinator/coordinator-questions.ts`, `apps/server/src/runtime/conversations/question-attachments.ts`, `apps/server/src/services/oar/worker-hand-back.ts`, `worker-needs-owner-attachments.ts` | Worker escalations surface as structured cards; `ask_user` decisions route back through `answerChiefQuestion`, attach only current-round incremental deliverables (`deliverablesSince`) plus explicit/inline refs (no stale merge on replay), Coordinator never emits `<replies>` for decisions or `needs_input` relays, and `NEEDS_OWNER` fallback ingests in-workspace deliverable files into native `attachment:<id>` cards while rejecting path traversal |
| Retry & parking | `apps/server/src/runtime/tasks/retry-policy.ts`, `retry-parking.ts`, `stranded-todo-repair.ts` | Follow-ups failing before real work reopen up to `RETRY_STREAK_LIMIT` (deterministic failures once), then wake Coordinator |
| Helper subagents | `apps/server/src/services/oar/hierarchical-workers.ts`, `apps/daemon/src/runtime/oar/helper-crew/mcp-mount.ts` | Depth-1 only; carry parent `runEpoch`; capped by `DEFAULT_MAX_RUNNING_HELPERS` with FIFO queueing; mount role-scoped MCP (`cairn-helper` for `worktree`, `cairn-helper-ro` for `shared` with read-only ACL on both `tools/list` and `tools/call`) reusing the parent Worker stdio pool while excluding `helperTools` and owner-card tools |

### Owner Reply and Silence Outcomes

- **One closing channel per OAR turn**: OAR Coordinator mounts `reply_to_owner({ text, dedupeKey?, evidence? })` and `no_action_needed({ reason, evidence? })` as L1 built-ins and does not mount `notify_owner`. Each `coordinator_turn_outcome` row is keyed by `turnId` and read directly from SQLite (`readTurnOutcomeKind` in `turn-outcome.ts`); non-OAR IM keeps its legacy `isStrictNoop` handling of `<noop/>` text and never reads `coordinator_turn_outcome`. Once recorded for the current `turnId`, an explicit `reply` outcome always delivers even if trailing model output after the tool call fails or aborts (`resultStatus === 'completed'` is required only for unrecorded plain-text or fallback deliveries).
- **Mutex and restart-safe dedupe**: A turn records at most one closing outcome. An identical `turnId` retry returns without writing a second row; a conflicting second closing call fails with HTTP 409 (surfaced as `isError: true` so the turn continues). `reply_to_owner` also claims optional `dedupeKey` atomically through the partial unique index `(threadId, dedupeKey)` (`WHERE dedupeKey IS NOT NULL`), so concurrent or post-restart repeats record a `no_action` (`already_reported`) marker for their own turn instead of a second reply and never deliver twice.
- **Single settlement plan (`planOwnerTurnDelivery`)**: `services/coordinator/index.ts` computes one deterministic plan per turn. `reply` delivers `text` through the assistant message and automation relay path; `no_action` on non-user turns delivers `historyText = ''` so neither a bubble nor a push is emitted (a mistaken `no_action` on a direct user turn still falls back to prose so the user is never ignored).
- **No-disposition fail-closed (`kind = 'none'`)**: When a completed turn records neither a closing outcome nor an `ask_user`/approval card, `recordAbsentTurnOutcome` persists `kind = 'none'`. On failure wakes (`[wake:failed]`) a plain explanation is delivered verbatim, while a completed turn with neither disposition nor text (`prose === ''`) emits exactly one concise `FAILURE_WAKE_FALLBACK_NOTICE` so a real failure never disappears; routine wakes without disposition stay silent (`0` bubbles) and runtime-failed turns (`result.status = 'failed'`) rely on the existing `CHIEF_TURN_ERROR_KIND` card without duplicating it.
- **Legacy silent-promotion boundary**: `promoteSilentResultReply` skips any turn that has a `coordinator_turn_outcome` row (`kind` of `reply`, `no_action` or `none`), keeping legacy prose promotion strictly on turns without a structured outcome. OAR wake prompts never instruct `<noop/>`; stray `<noop/>`-only text with no tool outcome is still classified as quiet text by `classifyQuietNoop` (never surfaced or treated as a missing-disposition failure), and non-OAR `isStrictNoop` text parsing remains untouched.
- **Evidence guidance, not a merge gate**: `evidence` is optional; outcomes without evidence record `verificationState = 'reported'` with guidance to attach proof. Merge authority stays with CI checks and the owner merge card.
- **Prompt routing & placement without touching owner text**: `TURN_CLOSING_PROMPT` sits at the end of the stable prompt sections (just before `MARKED_SENTENCE_PROMPT` and `SUGGESTED_REPLIES_PROMPT`, keeping `SUGGESTED_REPLIES_PROMPT` last for clients that parse `<replies>` tails), and OAR `automations` tool descriptions direct quiet checks to `no_action_needed` instead of `<noop/>`. On ACP harnesses that do not support `appendSystemPrompt` as a session option (`systemPreambleOf`), the assembled stable prompt becomes the cold-turn `pendingSystemPreamble` placed ahead of the user message, so closing rules sit adjacent to the owner's words while `formatTurnPrompt` and `nextPrompt` keep direct `user` prompts verbatim (preserving mid-turn steer coalescing and internal `[memory_flush]` prompts). `formatTurnPrompt` appends the explicit closing-tool and tool-search reminder to `worker_completion` and `automation_wake` prompts. `SUGGESTED_REPLIES_PROMPT` excludes `reply_to_owner` turns, and `reply_to_owner` strips any trailing `<replies>` markup via `withoutRepliesTail`.
- **Role boundary and retired `notify-owner.ts`**: Only the OAR Coordinator MCP server (`buildCoordinatorMcpTools`) mounts `reply_to_owner` and `no_action_needed`. Helper host tools (`buildHelperHostTools`) never mount them because Helpers return findings to their parent Worker, and Worker closing-prompt / tool attachment changes belong to T4 (`#7975`). The legacy OAR `notify-owner.ts` module and its dedicated automation test are retired in the same change (Single path); non-OAR `isStrictNoop` handling is unchanged.
- **Live eval quiescence (`runner.ts` `settle`)**: The coordinator behavior harness waits for real coordinator quiescence—two consecutive `hasPendingTurn(tid) === false` checks 200 ms apart (re-waking and awaiting `live.idle()` when pending, with a 120 s deadline that raises `coordinator_settle_deadline_exceeded` into `incompleteReason` for retry/inconclusive accounting)—instead of burning eight microtask spins while a drain or backoff timer is still pending.

### Task Ownership, Modes & Q4 Plan A Prompt Guidance

- **`todo.mode` (`'plan' | 'execute' | 'lookup'`, default `'execute'`)**: Coordinator sets `mode` on `dispatch_task`. Zero-diff Worker turns no longer auto-close as `done`: zero-diff `plan` transitions to `confirm`, while zero-diff `execute`/`lookup` remain non-terminal for Coordinator wake with fail-closed `fallbackUnresolvedWakeTodosToConfirm` when a wake ends without an explicit closing reply.
- **Gated `complete_task`**: Coordinator-only `complete_task({ todoId, summary, ownerQuote? })` enforces `409 Conflict` guards for unmerged changes (G1), open pending cards (G2), and a verified current-turn `ownerQuote` for `plan` tasks (G3).
- **Dual-view `ask_user`, `hasOpenWorkerCard` & `targetSessionId` fallback**: On `needs_input` wakes, when an open Worker decision card already exists (`hasOpenWorkerCard: true`), Coordinator must not duplicate `ask_user` (closes with `no_action_needed("already_reported")` or at most one brief summary sentence); when no Worker card is open, Coordinator calls `ask_user({ targetSessionId })` so the owner's answer routes directly back to the task. Direct owner messages in a task thread supersede non-approval Worker `ask_user` cards (`superseded_by_message`) while preserving approval cards, and settled/superseded decisions sync back to Coordinator context.
- **Q4 Plan A presentation & heavy-plan Markdown offload**: Workers write with reader-first clarity (no rigid sentence quotas, no mandatory `<details>` drawers), offload heavy plans/reviews via `attach_file` `.md`/`.html` to the right-panel rich Markdown preview, and always use `ask_user` for structured decisions instead of prose Q1–Q4. For pure-backend changes without an attached visual report, Coordinator gives a concise 3-line behavior summary above the merge confirmation card.

## Role-Scoped MCP Access & Two-Tier Tool Loading

- **Server naming topology (Option A)**: Each role mounts one distinct gateway (`cairn-coordinator`, `cairn-worker`, `cairn-helper` for `worktree` Helpers, `cairn-helper-ro` for `shared` Helpers), matched uniformly via `isCairnMcpServerName()` in `packages/shared/src/tool-call.ts`.
- **Two-tier loading (zero Settings UI)**: 100% of Cairn built-in tools across Coordinator, Worker (including `read_mention`, `send_later`, `subscribe_pr`, `watch_url`, `unwatch_url`, `helperTools`, and `machineHostTools`), and Helper are pinned to **L1** (`alwaysLoad: true`); 100% of external Connectors (HTTP and local stdio) are **L2** (`alwaysLoad: false`).
- **Role invariants**: Coordinator receives read-only HTTP Connectors only; Worker receives full read/write HTTP + stdio Connectors; depth-1 Helpers reuse the parent Worker stdio pool without spawning duplicate processes, enforce `readOnly` ACL on both `tools/list` and `tools/call` for `shared` mode, and never inherit `helperTools` or owner-card tools (`ask_user`, `request_approval`, `offer_app`).

## Failure & Recovery Guarantees

- **Superseded sessions**: Reopen and resume paths check `isSupersededWorkerSession` before dispatching so stale workers never overwrite newer runs.
- **Offline runners**: Disconnected runners park active sessions as `parked_offline` and recover in place without incrementing `runEpoch` via `reconcileOarWorkerPresence`.
- **Stranded todos**: `repairStrandedWorkerTodos` reconciles lost status syncs when the underlying OAR session has already settled.
- **Deterministic deletion/archiving**: Archiving or closing a task stops active work, follow-ups, wait timers, and queued merges via `apps/server/src/runtime/tasks/build-stop.ts`.
- **Archived tasks are never resumed by `steer_task`**: `handleSteerTask` in `oar-coordinator-mcp-task-control.ts` checks `archivedAt` on both the explicitly targeted Todo and every Todo linked to `targetSessionId` (`latestBuildId`) before calling `relayOarWorkerInput` or `reopenSteeredTodo`. Steering an archived task returns HTTP 409 naming `dispatch_task` with `sourceTodoId` (or unarchiving first via `archive_tasks` with `restore: true`), and leaves `phase` and `archivedAt` untouched — never producing a task that is `phase: 'building'` yet hidden by `archivedAt`. When both `sessionId` and `todoId` are passed, `handleSteerTask` verifies that the Todo's `latestBuildId` equals `sessionId` and otherwise returns HTTP 400, so the session steered and the task linked in the reply are always the same task. To continue an archived task, find it with `list_tasks` (`includeArchived: true`) and call `dispatch_task` with `sourceTodoId`.

## Dispatch Idempotency and Active-Dedup Boundary

- Three distinct mechanisms govern duplicate worker dispatches in `worker-dispatch-core.ts` and never share keys: explicit `clientMessageId` coalescing (`coalesceClientMessage` plus `dispatchClientMessageId` persistence) returns the original session for retries of the same request; the deterministic failure circuit breaker hashes `[teamId, parentChiefThreadId, projectId, runtime, model, normalizedPrompt]` without task title; and the 2-minute active-session dedup index (`parentChiefThreadId` set, no `clientMessageId`) hashes that prompt tuple **plus normalized `title`**.
- Because Coordinator `dispatch_task` on an owner chat turn forwards the owner's verbatim request (`workerPrompt`), two sibling `dispatch_task` calls in the same turn share `prompt` even when targeting different deliverables; including normalized `title` in `activeDispatchDedupFingerprint` ensures differently titled tasks each spawn their own Worker session and Todo instead of silently coalescing into the first task.
- `oarWorkerDispatchResponseSchema` exposes optional `deduplicated` (`true` when an existing session was returned rather than a new session created). When `dispatch_task` receives `deduplicated: true`, it still links/returns the existing Todo via `linkWorkerTodoAndWatch` but does **not** overwrite the existing chief tool-call message (`dispatch-call-<workerSessionId>`), and returns an explicit reuse `summary`/`note` (telling the model no new worker started, to use `steer_task` for additions, or pass a distinct `title`/`clientMessageId` for a genuinely separate task) instead of the generic "Started on ..." message.
- **Split-dispatch scoping with `scopeQuote`**: When one owner chat message asks for multiple independent deliverables, `dispatch_task` accepts an optional `scopeQuote` that must be a verbatim non-empty substring of an `author: 'owner'` segment in the current user turn's `turnRequest`. The server never rewrites model-supplied task text: if `scopeQuote` is missing from the current owner message, if the turn is not a substantive user chat turn (for example a wake or automation turn), or if it is combined with `start: false`, `dispatch_task` rejects with HTTP 400.
  - For a new task (no `sourceTodoId` / `todoId` / `supersedesTodoId`), the Worker receives a request whose `segments` contain only that scoped owner quote (marked `span: 'quote'`), keeping its message lineage, `briefing`, and authorized attachments while excluding sibling deliverables.
  - For a continuation or handoff carrying `sourceTodoId` / `supersedesTodoId` / `todoId`, `inheritTodoRequestState` (`dispatch-request-lineage.ts`) inherits the origin task's requirement, decisions, and attachments as `baseSegments` and appends only `scopedTurnSegment` (deduplicated by normalized text, not by message key, so two distinct quotes from the same chat message stay distinct) as the new-turn delta.
  - `dispatchOncePerTurn` (`oar-coordinator-mcp-task-control.ts`) includes `scopeQuote` in its per-turn dedup cache key, so two same-turn calls with the same `title` but different `scopeQuote` values never collapse into one dispatch.

## Related Decisions

- [03. Merge Queue & Delivery Pipeline](./03-merge-queue-and-delivery.md)
- [05. OAR Runtime & Harness Boundary](./05-oar-runtime-and-harnesses.md)