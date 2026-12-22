# Server rules

This file is read before editing anything under `apps/server`. It merges the former
architecture notes for data, tasks, channels and MCP; keep it current in the same
change that alters the behavior it describes.

## Data and storage

## Authoritative state

`apps/server` uses SQLite through Drizzle. The schema is the source of truth for low-frequency product state: teams, projects, tasks, schedules, messages, machines, credentials metadata, memory metadata and operational records. Runtime secrets or tokens are stored only in the designated secret storage paths, never in ordinary text fields.

Schema changes must be real migrations:

1. edit the Drizzle schema,
2. run the package's `db:generate`,
3. inspect the generated migration,
4. run `db:check` or the repository-level migration validation before landing.

Do not edit applied migrations to hide drift. If production needs a repair, use the explicit operational migration-repair path and document the reason in the change.

## Data home

A self-hosted control plane keeps its mutable product data under its Cairn data directory (normally `~/.cairn` on the server host). Treat that directory as private machine state:

- database files and migration metadata,
- uploaded files and deliverables,
- runtime/session artifacts needed for resume,
- OAuth tokens and other secrets,
- service logs and diagnostic state.

Backups are operational requirements, not optional artifacts. Use `docs/ops/database-backup.md` and `scripts/ops/deploy/backup-server-db.sh`; restore behavior is exercised by the restore-drill scripts.

## Streams and transcripts

Agent output is high-volume and often incremental. The server and runner use structured records rather than scraping terminal text whenever the runtime exposes structured events. Persist enough session metadata to support reconnect, resume, auditing and user-facing paging, but do not copy entire transcripts into relational rows unless the product query needs them there.

When adding a stream event, define its ownership clearly:

- server-owned status transitions belong in server state,
- runtime-owned output belongs in runtime/session records,
- UI projection belongs in web selectors and must not become a third source of truth.

Helper sessions are registered by the runner under their worker (`registerHelperSession`) and carry the worker's `runEpoch`: the server is the single authority for the per-runner concurrency cap (`DEFAULT_MAX_RUNNING_HELPERS = 4`), queueing excess helpers (`queuedAt != null`) and promoting them FIFO via `promoteNextQueuedHelper` / `/wait-slot` as slots free up; they end (including queued ones) when that run ends or stops and are parked while the runner is away (`reconcileHelperSessions`), and post-restart runner backfill (`backfill: true`) appends unacked records for the helper's `runEpoch` without reopening settled status. They never touch tasks, notifications or follow-ups.

## Attachments and deliverables

User files, generated artifacts and task outputs are binary/data artifacts. Store them through the existing upload/deliverable paths, with size/type validation at the API boundary. A link in a transcript is a reference to stored content, not the content itself.

## Memory

Coordinator memory is product data with retention and privacy implications. Keep memory entries inspectable in the UI, scoped to the correct project/team context, and out of worker prompts unless deliberately injected by the context-building path. Memory writes are not a bypass around user intent: a worker should not silently mutate long-term memory as a side effect of code execution.

All memory reads and writes stay closed-loop under the 8 KB MCP transport gate without bypasses: `memory_search` read pages budget serialized JSON below 8 KB with lossless byte/line cursors; `memory_write` exposes atomic `append` and `patch` alongside post-write index rotation enforcing both 200 lines and 25 KB while preserving protected owner lines and capping topic files at 64 KB (`memory-files-and-memory-tools-vnext-roundtrip.test.ts`).

## External effects

Git pushes, PR edits, messages, emails, webhook calls and deployment actions are external effects. Record enough local state to make retries idempotent and user-visible. Prefer explicit user/system action records over hidden fire-and-forget calls.

## Tasks and execution flow

A task is the unit of delegated work. It carries intent, project context, assignment/routing information, execution state and user-visible results. The Coordinator can create tasks, but execution belongs to runners.

## Lifecycle

The exact status names live in shared/server schema and UI selectors; keep them synchronized. Conceptually a task moves through:

1. created/triaged,
2. waiting for an eligible machine/runtime,
3. running on a runner,
4. waiting on the owner for a question/approval when needed,
5. completed, failed, stopped or blocked,
6. review/merge/follow-up where applicable.

Do not represent waiting states by overloading running. The UI and notification system depend on knowing who is blocking progress.

## Assignment

A task has a project/repository context and may prefer or require a machine/runtime. Routing should use registered machine capabilities and current availability. If no suitable machine exists, say so explicitly.

A subscription's chosen models (the team row's `subscriptionModels` column, per vendor, written only by `PUT /api/teams/:id/subscription-models/:vendor`) are the one truth for which runner-discovered models are offered: `listVendorModelSources` applies the choice to every source of that vendor, the server account's included, so pickers, dispatch candidates and routing follow it, and the upstream catalog is the same function with no choice (`subscription-models.test.ts`). Server-to-runner requests that wait for an answer go through `requestRunnerReply` (`runner-replies.ts`), each kind with its own reply route.

Runner quota eligibility via `runnerHasUsableVendorAccount` is the single source of truth across dispatch, `getModelSources`, `getModelRouting`, and `listLiveModelCatalog`: runners whose managed account inventory has exhausted a model quota group report that model unavailable/non-runnable before selection (`merge-queue-and-stop-task-recovery.test.ts`).

## Workspace and git outcome

Code tasks normally use isolated runner workspaces/worktrees. Completion may produce commits, diffs, files, reports or external actions. The result must be inspectable before merge unless the user explicitly chose an automatic path. Local merge helpers and push/PR behavior are part of the product, not incidental shell commands.

## Review and merge

Review outcomes belong in product state. When a task is part of a landing flow, use the repository's real merge queue contract rather than a task-local shortcut. A failed merge or test is a first-class state that can trigger repair/follow-up work.

A project merges one task at a time per target branch. The line is every task whose current run (`latestBuildId`) has its session's `ship` `queued` or `shipping`, ordered in `merge-queue.ts`; `task-ship.ts` starts and ends merges. A merge that can no longer progress ends there and the next task starts: every server-side stop, archive, dispose or retire of the session calls `endMergeOfStoppedSession`; `advanceMergeQueues` sweeps any `shipping` entry that fails `shippingCanProgress` (archived, settled, `needs_attention` or `interrupted`) through `settleStoppedMerge`; a ship or catch-up prompt that cannot be relayed ends it (`endMergeIfNotRelayed`); the catch-up turn is the epoch its catch-up follow-up landed in (`isCatchUpTurn`). `merge-queue.test.ts` and `merge-queue-and-stop-task-recovery.test.ts` lock this.

## Follow-up and retries

Retries should be explicit and bounded. Preserve the relationship between an original run and its retry/follow-up so the user can understand why work restarted. Do not silently loop failed workers. A follow-up whose epoch fails before doing any work is reopened at most `RETRY_STREAK_LIMIT` times for the same cause (a deterministic cause: once); the session then stays `failed` with the cause until the owner sends new input (a Coordinator steer does not reset the budget). The Coordinator gets one `[wake:failed]`, when the follow-up stops; a failure that will be retried wakes nothing (`resumeRelayedFollowupsOnTerminalStatus`, `failedEpochRetryOwed`).

The session table's kind and status columns take their TypeScript types from `OarSessionKind` / `OarSessionStatus` in `packages/shared` and are guarded in SQLite by triggers (migration `0352_session_enum_guard`), so no writer, including raw SQL, can store a value the API response schema rejects; `session-enum-guard.test.ts` inserts every enum value and one outside value. Adding a status or kind means adding it to the shared enum and to a new migration that recreates those triggers.

A task runs one worker session at a time: the task row's `latestBuildId` is the current one, and `todo_run` (kept by SQLite triggers on every write of that pointer) is the run history the task view pages through. Each scheduler tick retires any session in a task's history that is no longer its current one (`retireSupersededWorkerSessions`): a running turn is aborted, an idle or quota-waiting session is disposed, so a replaced session never resumes. Every path that reopens a settled or parked session (quota release, owner handoff, follow-up resume) refuses a replaced one through `isSupersededWorkerSession`, and the quota release re-reads its control and the session just before dispatching, so a sweep that waited on another task never resumes a session something else already released. `build-stop-superseded-session.test.ts` and `quota-wait-resume-once.test.ts` lock this. Deleting or archiving a task stops its live session and drops every follow-up still queued for its sessions (`stopActiveStepsForArchive`); `task-delete-archive-stops-work.test.ts` locks this, and manual `done`/`closed` exits (`prepareStopFor` / `updateAutonomousTodo` / Coordinator `archive_todos` with `close`) share the same followup, quota-wait, and merge-queue teardown (`apps/server/test/oar-git-credential.test.ts`). A quota-parked session stays `rate_limited` and its task stays `building` with the wait armed until the window resets or the owner switches model, account or runner; the end-of-turn sync of `rate_limited` never settles the task, and switching the account of a parked session continues it through the same handoff as a model switch (`parked-task-lifecycle.test.ts`). A task whose session ended while its status sync was lost is repaired each tick by `repairStrandedWorkerTodos`, which wakes the Coordinator only for sessions that ended within the hour. A waiting-merge task whose branch is already contained in the base branch settles to done at the next background test merge (`contained`, `main-catch-up.test.ts`).

Per-runner account quota holds in each runner's capability account list (preserved across presence heartbeats by `mergeReportedCapabilities`) are the single source of truth for runner quota eligibility, with per-machine `provider_credential_state` (`${teamId}:${provider}:${machineId}`) as fallback when a runner lacks account inventory; a single runner's failure never blocks other runners with quota or unaffected quota groups, runner-hosted subscription vendors ignore unattributed legacy team-wide `usage_limit` rows, live presence capability reports automatically heal stale `usage_limit` states and immediately sweep/unpark `rate_limited` sessions (including orphan initial-dispatch sessions and same-runner live account recoveries), Coordinator `dispatch_task` shares `quotaWaitDispatchPorts` with `oarWorkerDispatchOf`, and queuing a merge (`startOarSessionShip` / `advanceMergeQueues`) transitions `needs_input` tasks to `waiting_merge` (`apps/server/test/quota-live-autodetect.test.ts`). Every worker dispatch, reconnect resume, quota auto-resume, handoff, and follow-up path routes through the shared eligibility gate (`runnerAccountEligibility` / `isRunnerEligibleForDispatch` / `tryWorkerDispatchRunner`) and `routes-oar-streams-quota-exhausted-routing.test.ts` locks this.

A failed Coordinator turn is retried in place, whoever retries it (the owner's 重试, the quota sweep, a model switch): `retryFailedChiefTurns` queues again every input that failed since the Coordinator last ran one, folding worker wakes into one, and deletes only their `chief-err-*` rows. Worker files, reports, question cards and replies that arrived meanwhile stay in the conversation, and worker questions are answered without the Coordinator. `coordinator-outage-worker-items.test.ts` locks this.

A Coordinator model whose runtime is not installed or signed out on the Coordinator host (the local runner for runner-CLI vendors such as Doubao, `server` for Codex/xAI/Copilot server accounts) is a runtime block, classified only by `coordinatorRuntimeBlock` from the host's reported inventory and account slots; web never infers it from error text. The same block drives the pick-time card (the chief snapshot's `outage` of kind `runtime-block`), the parked turn (`claimHead` and a failed run settle with a `block` on the `chief_turn_error` row), and the install request (`installMissingCoordinatorRuntime`). Open pages learn of a block appearing or clearing from the team event of type chief.updated, which `markPresence` publishes when the local host's account states or runtime inventory change and the server-host account manager publishes with its own presence; the guide card starts the login on its one click. A signed-out block names the host's expired login (`signInAgainAccountId`) when one exists, so the guide signs that account in again; a runner that keeps one sign-in per vendor refuses a second login beside it. A parked turn is an ordinary failed turn: `sweepCoordinatorQuotaRetries` (scheduler tick, runner presence, server sign-in) reruns it through `retryFailedChiefTurns` once its block is gone or changed, and `claimHead` folds parked turns ahead of a newer message so none is stranded. A turn that failed before the host reported its sign-out stores no block; the same sweep parks it on the thread's runtime-block outage once the host reports (`parkOnBlock`), so the guide's promise that the message sends itself holds, and the ACP install probe re-probes an agent its catalog cached as unavailable, so the rerun after sign-in sees the host as it is. The owner's model pick is never replaced while blocked. `docs/tla/runtime/CoordinatorSignInWait.tla` models this; `coordinator-runtime-sign-in.test.ts` locks it. 测试模型 on the Coordinator's vendor also runs `checkReadiness` on `OarCoordinatorSupervisor`, which mounts the coordinator MCP and opens the native session through the same `prepareCoordinatorNativeOpen` a turn uses, so a test cannot pass where the turn's session open fails; `coordinator-model-test-readiness.test.ts` locks it. The Cairn tools reach every harness through one MCP server, `createSessionMcpServer` in `@cairn/oar-runtime`, and it answers every list request of each capability it declares, the empty resource-template list included, because Doubao's MCP helper marks a server FAILED when one is refused; the same test runs a Doubao turn that lists every declared catalog and calls `list_tasks`.

A Coordinator turn stays single-owner across its full live window, from session cold-open before the first prompt through any `InterruptBatch` abort-and-replacement steer on runtimes without native steer: `hasActiveTurn` covers both cold-open preparation and in-flight execution so user messages arriving mid-open promote to `steer` instead of queueing behind a claimed turn, transitional interrupt aborts never terminate the turn early or leave an unowned runtime prompt running, and the worker adapter mirrors the same transitional interrupt guard (`coordinator-cold-open-and-interrupt-steer.test.ts`).

A `parked_offline` worker stays waiting on a machine only while no runner holds or can run its current epoch: reconnecting with the epoch still in `held` (`reconcileOarWorkerPresence`) or appending live runner frames (`appendInternalSync` in `apps/server/src/services/oar/oar-stream-store.ts`) restores the session's live status in place without bumping `runEpoch`, in-window `POST /api/machine/presence` wakes unassigned `parked_offline` workers (`resumeParkedOarWorkersForMachine`) alongside `GET /api/machine/stream`, and every unpark transition publishes the linked task (`publishLinkedTodo`) so `waitingOn` clears immediately (`parked-offline-online-recovery.test.ts`).

The task row's `request` column (falling back to its `spec` column, then the latest session's recorded prompt) is the authoritative source of a task's original requirement, prior briefing, owner decisions, and owner attachments. Every `dispatch_task` continuation, retry, split, or in-place run (`sourceTodoId`, `supersedesTodoId`, `todoId`) inherits them through `inheritTodoRequestState` (`dispatch-request-lineage.ts`) while keeping third-party issue fencing and attachment allowlists intact; non-substantive turns (`"？"`) or briefing-only dispatches without lineage fail closed (`400`). In-place workspace handoffs (`handoffOarSession`) carry the full goal budget (`6,000` chars) and decisions and preserve the brief alongside non-ship queued follow-ups. `dispatch-request-lineage.test.ts` locks this.

## Task orchestration

The static database-backed Task DAG design is retired. `docs/oar-vnext.md` Decision 1B keeps decomposition, ordering and verification in the model through flat harness primitives; avoid adding another parallel task-orchestration model outside that path.

## Channels and notifications

Cairn meets the owner where they already are: web/desktop UI, IM, schedules and push notifications. These are entry and notification channels, not separate agents.

## Inbound channels

IM/webhook routes live in `apps/server/src/routes/im.ts`, `apps/server/src/routes/schedule-webhook.ts` and related services. Every inbound message must be authenticated/validated at the boundary, normalized into product state, and then handed to the Coordinator or task system. Do not let channel-specific payload shapes leak deep into orchestration logic.

## Presence-aware outbound routing

`apps/server/src/services/notifications/notification-router.ts` decides where a user-visible event should go based on presence and channel configuration. Use it for events such as needs-you, task completion/failure, approval requests and important errors. Do not bypass it with one-off direct sends unless the event is genuinely channel-specific.

Routing should prefer the active desktop/web surface when the owner is present and use IM/push when away. Duplicate notifications are a product bug; if retries are needed, make them idempotent.

## Worker questions and approvals

`apps/server/src/services/oar/worker-question-forward.ts` carries worker questions toward the owner and returns answers to the waiting worker. A question is part of the worker/session state machine: unanswered, answered, expired or superseded. The UI should show the question where the work lives and, when presence routing requires it, forward a concise actionable copy to the owner.

A worker session holds one open question card and one open approval card. When the session asks again while its card is open (the model retrying a host-tool call cut off by a server restart, or re-asking after the card parked), `forwardOarQuestion` / `forwardOarApproval` re-open that card with the latest wording at the new ask time; host-tool request ids are minted per call and are not the card's identity. `test/oar-host-tool-routes.test.ts` locks this.

## Schedules

Schedules are server-owned persistent state. A schedule wake should create or trigger exactly the work requested, even across server restarts. Missed/late behavior must be explicit; do not silently skip user-visible scheduled work.

The owning project's `archivedAt` timestamp is the read-only source of truth across project-owned resources: once a project is archived, every schedule write, delete, pause, resume, or manual run path across REST routes and MCP tools (`automationsToolInputSchema` mutating actions) must reject mutations with HTTP `409` via `assertScheduleProjectWritable` and `assertScheduleTargetActive`, resolving legacy schedule rows with `projectId === null` through their owning todo or thread. Reads stay allowed, unarchiving restores writes, and deleting or pausing a schedule on an archived todo or thread remains allowed while its project is active.

## Copy and identity

Channel copy is user-facing product copy. Say what happened and what action is available. Automated messages should identify as Cairn/agent output where the channel requires it, and must not leak private repo paths, secrets or raw exception text.

## MCP and tools

Cairn uses MCP in two directions:

1. agents receive tools through MCP-compatible bridges, and
2. Cairn may expose selected product capabilities as tools to agents.

## Configuration ownership

MCP server definitions are configuration, not code. They belong in the existing settings/configuration path and may carry references to secrets, but never plaintext secret values in docs or fixtures. Validate configuration before storing or using it; a malformed config should fail closed.

There are three common server kinds:

- local stdio servers launched in the execution environment,
- remote HTTP/SSE servers reached over the network,
- Cairn-native bridges that expose host, browser or product capabilities.

Every `mcp_connector` row is global: no scope, project, enabled switch or runner filter. A row exists only because the owner added it or imported a 本机配置 entry (`mcp-local.ts`; runners report host entries into the `detectedMcp` column of `machine`, and sync never inserts rows). A stdio row reaches every runner except one whose own check reported it cannot start there (`machineAvailability`); its status is `error` when any runner failed, or when an online runner has not reported it once the first check window has passed (`not_synced`), and `connected` otherwise. Stdio servers launch only on runners; the Coordinator reaches HTTP connectors through the broker, read-only.

## Secrets and OAuth

OAuth tokens and API keys live in the control-plane secret store or the approved machine credential path. A runner receives only the scoped environment/bridge access needed for the task. Control-plane Git writes include `workflows: write` (`apps/server/src/services/integrations/github-app-token.ts`) and OAuth `workflow` (`packages/shared/src/records/github.ts`), and `POST /api/machine/oar/credential` resolves session Git credentials via `apps/server/src/services/oar/oar-git-credential.ts` for `github`, `hosted`, and GitHub-backed `local` projects (`apps/server/test/oar-git-credential.test.ts`). Logs, event streams and error reports must redact secret-shaped values; `scripts/ops/security/secret-scan.mjs` and the public-content gate are the repository-level backstop, not the first line of defense.

Remote OAuth flows should use the existing relay/callback design so a headless server can complete a browser-based authorization without copying tokens through chat.

## Tool exposure rules

- Expose the smallest useful capability set to each runtime.
- Host-shell, browser-control and computer-control tools are high privilege; they must stay behind the runner host-permission path.
- Tool names and schemas are contracts. Renaming or deleting one requires checking all callers, tests and docs.
- A tool that performs an external effect must validate input at the server boundary and make the effect visible in product state where practical.
- Every 8 KB gated MCP output supports orthogonal JMESPath, line/substring, and character `offset`/`nextOffset` chunking with diagnostic errors and a 3-strike futility circuit breaker (`mcp-result-gate-jmespath-lines.test.ts`).

## Debugging

When a tool path fails, reproduce with the smallest direct call first, then trace bridge transport, runtime serialization and server authorization in that order. Do not debug MCP behavior only through a full agent prompt unless the prompt construction itself is the suspected cause.

A model reply cut off by the output limit ends the turn, never continues it: `outputLimitStop` (`packages/oar-runtime/src/output-limit.ts`) turns a pi assistant `message_end` with `stopReason: 'length'` into a failed turn with a plain reason, in the Coordinator supervisor (which then aborts the runtime) and in the worker adapter's terminal observer (`output-limit-stop.test.ts`, `coordinator-output-limit-stop.test.ts`). Catalog-derived models send at most `MAX_OUTPUT_TOKENS_PER_REQUEST` (32,000, OpenCode's documented default output limit for unlisted models) via `stepModelFields`; a model's own declared `maxTokens` is kept. OAR's runtime-neutral `maxTokens` session option is refused by pi, claude, codex and opencode, so the limit lives in the model definition, not the session options.

The `outside_usage` table is the source of truth for usage machines had outside Cairn: runners report it through `POST /api/machine/outside-usage`, a day is replaced only by an equal or larger total because the tools prune old logs, and `dailyUsage` adds it as `outside` and `machines` beside `coordinator` and `tasks`. Clients total a day with `dailyUsageTotal`, never by adding the parts themselves (`test/outside-usage.test.ts`).
