# Server rules

Invariants for `apps/server` (SQLite + Drizzle control plane). Update this file in the same change that alters any contract below.

## Schema, enums, backups, and helpers

- Apply schema changes through real Drizzle migrations (`db:generate`, `db:check`); keep applied migrations immutable. `OarSessionKind` / `OarSessionStatus` are guarded by SQLite triggers (`0352_session_enum_guard`, `session-enum-guard.test.ts`); extend the shared enum and recreate those triggers in a new migration. Back up data root and secrets via `docs/ops/database-backup.md` and `scripts/ops/deploy/backup-server-db.sh`.
- Helper sessions registered via `registerHelperSession` carry the worker's `runEpoch`. The server enforces `DEFAULT_MAX_RUNNING_HELPERS = 4`, FIFO queueing via `promoteNextQueuedHelper` / `/wait-slot`, parking via `reconcileHelperSessions`, and post-restart `backfill: true` without reopening settled status or touching tasks, notifications, or follow-ups.

## Memory and MCP gates

- Keep `memory_search` responses under the 8 KB MCP gate with lossless byte/line cursors. `memory_write` provides atomic `append`/`patch` and post-write index rotation enforcing 200 lines / 25 KB while preserving protected owner lines and capping topic files at 64 KB (`memory-files-and-memory-tools-vnext-roundtrip.test.ts`).
- Every 8 KB gated MCP output supports JMESPath, line/substring, and `offset`/`nextOffset` chunking with diagnostic errors and a 3-strike futility circuit breaker (`mcp-result-gate-jmespath-lines.test.ts`).
- Every `mcp_connector` row is global (owner-added or imported via `mcp-local.ts`; runners populate `detectedMcp` and sync never inserts rows). Stdio status derives from runner `machineAvailability` reports (`error`, `not_synced`, or `connected`).

## Models, subscriptions, quota, and routing

- Team `subscriptionModels` (`PUT /api/teams/:id/subscription-models/:vendor`) is the single source of truth for offered runner-discovered models via `listVendorModelSources` (`subscription-models.test.ts`). Server-to-runner reply requests go through `requestRunnerReply` (`runner-replies.ts`).
- `runnerHasUsableVendorAccount` plus shared `runnerAccountEligibility` / `isRunnerEligibleForDispatch` / `tryWorkerDispatchRunner` is the single quota eligibility gate across dispatch, `getModelSources`, `getModelRouting`, and `listLiveModelCatalog`. Per-runner capability accounts (preserved by `mergeReportedCapabilities`) override fallback per-machine `provider_credential_state`, live presence heals stale `usage_limit` rows and sweeps `rate_limited` sessions, and Coordinator `dispatch_task` shares `quotaWaitDispatchPorts` with `oarWorkerDispatchOf` (`merge-queue-and-stop-task-recovery.test.ts`, `quota-live-autodetect.test.ts`, `routes-oar-streams-quota-exhausted-routing.test.ts`).
- Fail-closed model source whitelist: `getModelSources`, `defaultCoordinatorChoice`, `listLiveModelCatalog`, `runnerVendorSignedIn`, and `acpAgentAccountReady` never treat host CLI discovery (runner runtimes, Devin install state, Antigravity auth flag, or Claude Code report) or auto-discovered ACP agents as runnable when runner accounts are absent or empty. Account-vendor harnesses/ACP require an imported usable account (or explicit `provider` row), non-account harnesses (`dsh`, `fx`, etc.) require an explicit `provider` row, and non-account ACP agents require config source (`model-sources-fail-closed.test.ts`, `acp-doubao-account-gating.test.ts`).

## Merge queue and worker lifecycle

- One task merges per target branch per project (`merge-queue.ts`, `task-ship.ts`). Stops, archives, disposes, and unrelayed prompts settle via `endMergeOfStoppedSession`, `advanceMergeQueues`, `settleStoppedMerge`, and `endMergeIfNotRelayed`; catch-up turns match `isCatchUpTurn`; queuing a merge transitions `needs_input` to `waiting_merge` (`merge-queue.test.ts`, `merge-queue-and-stop-task-recovery.test.ts`).
- The owner merges from one place: the merge card (`mergeCardOf` / `startConfirmedMerge`, `merge-confirm.ts`), which `ask_user` makes from `mergeSessionId`. Its answer starts the merge itself, in every client and chat app through `answerChiefQuestion`, and covers only the commit named on the card: newer commits retire the card and ask on a new one, so a click on a stale screen merges nothing (`coordinator-questions-merge-confirm.test.ts`).
- A secret the Coordinator needs is a stored `request_secret` card (`secret-cards.ts`): the call returns at once, the value goes only to `POST /api/teams/:id/secret-requests`, and saving or declining at any later time wakes the Coordinator. A web search key is tried first and kept only if the engine takes it (`secret-cards.test.ts`).
- Where a project's code is, the Coordinator asks with a stored `request_project_code` card (`code-cards.ts`, `POST /api/teams/:id/code-requests`), and linking or declining wakes it. A task of a project without code runs in that project's own folder and prefers the computer that ran the project last (`project-folder-runner.ts`, `project-folder.test.ts`).
- Each task runs one active worker session (`latestBuildId`, `todo_run` history via triggers). Each tick calls `retireSupersededWorkerSessions`; reopen paths check `isSupersededWorkerSession` and re-read state before dispatch (`build-stop-superseded-session.test.ts`, `quota-wait-resume-once.test.ts`). Deleting, archiving, or closing tears down follow-ups, quota waits, and merge queue state via `stopActiveStepsForArchive` / `prepareStopFor` (`task-delete-archive-stops-work.test.ts`, `apps/server/test/oar-git-credential.test.ts`).
- Follow-ups that fail before work reopen at most `RETRY_STREAK_LIMIT` times for the same cause (deterministic: once), waking the Coordinator once when stopped (`resumeRelayedFollowupsOnTerminalStatus`, `failedEpochRetryOwed`). Quota-parked `rate_limited` sessions keep their task `building` (`parked-task-lifecycle.test.ts`). `repairStrandedWorkerTodos` heals lost status syncs, and contained waiting-merge branches settle to done (`main-catch-up.test.ts`).
- An owner message says how it arrives while an answer is being written (`arrival`): `interrupt` ends that answer (`cutIn` in `packages/oar-runtime`), `queue` waits for it to end, and without it the message joins the running answer at its next step. A task's queued messages are `oarSessionFollowup` rows in `queued_turn`; each takes one turn, and the task counts as finished only after the last (`oar-followup-resume.test.ts`, `coordinator-cold-open-and-interrupt-steer.test.ts`).
- `parked_offline` sessions recover in place without bumping `runEpoch` via `reconcileOarWorkerPresence`, `appendInternalSync` (`apps/server/src/services/oar/oar-stream-store.ts`), `resumeParkedOarWorkersForMachine`, and `publishLinkedTodo` (`parked-offline-online-recovery.test.ts`).
- Task `request` (falling back to `spec`, then latest session prompt) is inherited across continuation/retry/split/in-place runs via `inheritTodoRequestState` (`dispatch-request-lineage.ts`, `dispatch-request-lineage.test.ts`). `handoffOarSession` preserves the 6,000-char goal budget and non-ship queued follow-ups.

## Coordinator turns and runtime blocks

- `retryFailedChiefTurns` retries failed Coordinator turns in place while preserving worker files, reports, questions, and replies (`coordinator-outage-worker-items.test.ts`).
- `hasActiveTurn` keeps a single owner from cold-open through `InterruptBatch` abort-and-replacement steer (`coordinator-cold-open-and-interrupt-steer.test.ts`).
- `coordinatorRuntimeBlock` classifies missing/signed-out Coordinator runtimes (driving pick-time outage, parked turns via `sweepCoordinatorQuotaRetries` / `parkOnBlock`, and `installMissingCoordinatorRuntime`) without replacing the owner's model pick (`docs/tla/runtime/CoordinatorSignInWait.tla`, `coordinator-runtime-sign-in.test.ts`). Readiness checks and turns share `prepareCoordinatorNativeOpen` and `createSessionMcpServer` (`coordinator-model-test-readiness.test.ts`).

## Coordinator machine names

- Every machine name the Coordinator model reads (`list_machines`, the routing prompt section, `list_tasks`, `inspect_task`, `dispatch_task`) comes from `coordinatorMachineNames` (`apps/server/src/services/machines/machine-display.ts`, built on `cleanMachineDisplayName` in `@cairn/shared/machine-display-name`): owner alias, macOS computer name, `Windows 11`, or the Linux distro and version, never a raw hostname. Internal runners (`isInternalRunner`: `verify-mac-*` or tagged `internal`) are absent from all of them, `list_machines` carries no `hostname`, and a `dispatch_task` that names no machine returns no `machineName` (`coordinator-machine-names.test.ts`).

## Channels, questions, schedules, credentials, and usage

- Inbound channels live in `apps/server/src/routes/im.ts` and `apps/server/src/routes/schedule-webhook.ts`; presence-aware outbound goes through `apps/server/src/services/notifications/notification-router.ts`.
- Each worker session keeps one open question card and one open approval card via `apps/server/src/services/oar/worker-question-forward.ts` (`test/oar-host-tool-routes.test.ts`).
- Archived projects (`archivedAt`) reject schedule mutations across REST and MCP with HTTP `409` via `assertScheduleProjectWritable` / `assertScheduleTargetActive`.
- Control-plane Git credentials use `workflows: write` (`apps/server/src/services/integrations/github-app-token.ts`), OAuth `workflow` (`packages/shared/src/records/github.ts`), and `POST /api/machine/oar/credential` (`apps/server/src/services/oar/oar-git-credential.ts`, `apps/server/test/oar-git-credential.test.ts`). Secrets stay redacted (`scripts/ops/security/secret-scan.mjs`).
- Output-limit cutoffs end turns via `outputLimitStop` (`packages/oar-runtime/src/output-limit.ts`), and catalog models cap at `MAX_OUTPUT_TOKENS_PER_REQUEST` (32,000) in model definitions (`output-limit-stop.test.ts`, `coordinator-output-limit-stop.test.ts`).
- `token_usage` holds lifetime totals per session; anything about a time window reads worker tokens from `worker_usage_minute` (written beside it in `upsertWorkerTokenUsage`, kept 24 hours) and Coordinator tokens from `chief_turn_usage` (`quota-usage-recap.test.ts`).
- `outside_usage` accepts monotonic daily totals at `POST /api/machine/outside-usage`; clients total with `dailyUsageTotal` (`test/outside-usage.test.ts`).
