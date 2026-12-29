---
title: "06. Models, Accounts, Quota & Routing"
description: "Cairn never resells model tokens. Operators connect their existing subscriptions (ChatGPT/Codex, Claude Code, etc.) or API keys across multiple machines. The..."
---

Cairn never resells model tokens. Operators connect their existing subscriptions (ChatGPT/Codex, Claude Code, etc.) or API keys across multiple machines. The server combines live Runner capability reports with a single eligibility gate so tasks route only to machines and accounts that can actually run them.

## Routing & Eligibility Pipeline

```mermaid
flowchart LR
  RunnerCap["Runner Capabilities & Accounts"] --> Merge["mergeReportedCapabilities"]
  SubSSOT["Team subscriptionModels"] --> Sources["listVendorModelSources"]
  Merge --> Sources
  Sources --> Gate["runnerAccountEligibility / isRunnerEligibleForDispatch"]
  Gate --> Dispatch["tryWorkerDispatchRunner"]
  Gate --> Catalog["getModelSources / getModelRouting / listLiveModelCatalog"]
  Dispatch -->|"Available"| Run["Start Worker Session"]
  Dispatch -->|"Limited / Exhausted"| Switch["automatic-account-switch.ts"]
  Switch -->|"No alternate account"| Park["quota-wait.ts (park task as building)"]
```

## Model, Runner & Account Selection Funnel

When a Coordinator turn or worker task runs, selection proceeds through four sequential stages so routing rules, hardware health, warm repository caches, and account pools stay cleanly separated.

```mermaid
flowchart TD
  Start["Turn or Task Dispatch Request"] --> Stage1["1. Model & Runtime Resolution (routing-rules / model-routing / model-pick)"]
  Stage1 --> Stage2["2. Runner Eligibility Gate (isRunnerEligibleForDispatch)"]
  Stage2 -->|"Pinned machine"| Stage4["4. Account Selection on Chosen Runner"]
  Stage2 -->|"Auto placement"| Stage3["3. Runner Ranking (Warm Affinity + Least Busy + defaultMachineId)"]
  Stage3 --> Stage4
  Stage4 -->|"Active or spare usable"| Execute["Start or Resume Session"]
  Stage4 -->|"All local accounts blocked"| Wait["Park in building via quota-wait.ts"]
```

1. **Stage 1 — Model & Runtime Resolution** (`apps/server/src/services/providers/routing-rules.ts`, `apps/server/src/services/providers/model-routing.ts`, `apps/server/src/services/providers/model-pick.ts`): resolves the effective model and harness runtime in order: explicit turn or task override, project/role routing rule, team default, then vendor/runtime mapping.
2. **Stage 2 — Runner Eligibility Gate** (`isRunnerEligibleForDispatch` in `apps/server/src/services/oar/worker-dispatch-runner-selection.ts`): filters to runners that are online and WebSocket-connected, within the supported protocol window, healthy on disk and memory, equipped with the requested runtime/model and required capabilities, and cleared by `runnerDispatchAccountEligibility` (either the active account is usable for the model's quota group, or automatic switching is enabled with at least one non-paused usable spare).
3. **Stage 3 — Runner Selection & Tie-Breaking** (`pickLeastBusyRunner` in `apps/server/src/services/oar/worker-dispatch-runner-selection.ts`):
   - If a request names a specific machine (or a session is already bound to a runner workspace), Cairn honors that machine strictly instead of silently jumping hosts.
   - Otherwise, eligible runners are ranked by live active worker count.
   - **Warm Project Affinity**: runners whose `capabilities.cachedProjectIds` includes the task's `projectId` are preferred while `warmLoad < WARM_RUNNER_SPILL_LOAD` (`4`) and `warmLoad - overallLoad < WARM_AFFINITY_SPILL_DELTA` (`2`). Beyond either threshold, new tasks spill to the globally least-busy eligible runner.
   - Equal-load ties break in favor of `defaultMachineId`.
4. **Stage 4 — Account Selection on the Chosen Runner** (`apps/server/src/services/machines/runner-account-eligibility.ts`, `apps/server/src/services/coordinator/coordinator-account.ts`, governed by [`docs/ops/account-routing-playbook.md`](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/account-routing-playbook.md)):
   - **Strict non-subscription fence**: automatic rotation applies only to subscription accounts and never spills into metered/PAYG API keys.
   - **Stickiness (`StaysWhileUsable`) vs opening selection**: bound sessions keep their current account while usable to preserve Prompt Cache. Opening selection (`order` sequential drain or SWRR `weight` with live in-flight session penalty) runs at cold start and on cache-cleared Coordinator `handoff` compaction reopens unless manually pinned.
   - **Coordinator headroom reserve (`85%`)**: workers soft-yield when an account reaches the reserve threshold and another non-reserved usable spare exists, preserving headroom for interactive Coordinator turns.
   - **Anti-thrashing & failover**: on confirmed exhaustion with `automaticAccountSwitching` enabled (default-on), failover tracks `triedAccountIds`, caps switches at `MAX_ACCOUNT_SWITCHES_PER_TURN = 2`, enforces a 30-second vendor circuit breaker, isolates holds strictly to `(vendor, quotaGroup)`, and re-validates via CAS so paused or removed accounts are never selected. Post-429 summaries run only on a server-side lightweight `compaction` model channel (never on the exhausted old worker account); automatic Worker 429 rotation (`automatic-account-switch.ts`) and manual `handoffOarSession` share one Brief assembler (`assembleHandoffBrief` and `composeHandoffPromptWithOrigin` in `oar-session-handoff.ts`, with `git diff --stat`) (on a durable owner follow-up without delivery proof, automatic switch passes `followupMode: 'verbatim'` to replay `epochRestart.prompt` unchanged under its own `clientMessageId`, while manual handoff passes `'append_brief'` to frame `[Queued follow-up]` with the Brief), and `warm_idle` sibling sessions switch lazily on the next owner message rather than restarting eagerly.
  - **Single-source role compaction thresholds and handoff engine (`packages/shared/src/compaction-policy.ts`, `services/conversations/shadow-compaction.ts`, `services/conversations/role-compaction.ts`, `services/conversations/compaction-window.ts`, `services/oar/worker-compaction.ts`, `services/oar/oar-session-handoff.ts`, modeled by `docs/tla/runtime/AccountSwitchHandoffCompaction.tla`)**: Coordinator and Worker run **one compaction model and one handoff Brief pipeline**; only thresholds differ by role and come exclusively from the public `compactionThresholdsForRole(role, contextWindow, { modelId, overrides })` interface. Coordinator keeps `backgroundAt` from `compactAtForModel(kind: 'coordinator')` and `shadowAt = min(backgroundAt, floor(0.68 × W))`; Worker shadow trigger is `shadowAt = floor(0.70 × W)` (350K at 500K) with `backgroundAt` at 80% of window and `overrides` allowing explicit role-specific adjustment through the interface. `idle_pre_ttl` compaction is **enabled for both roles by default** both compute TTL via shared `modelCacheTtlMs` (per-turn cache-write deltas via `estimateLastTurnCacheUsage` on Worker, `lastTurnCacheWrite` on Coordinator), and both roles arm its timer through the same `armRoleIdlePreTtlCompaction` → `evaluatePreTtlIdleCompaction` function (`ttlMs >= 1h`, `contextTokens >= 60K`, warm `cacheRead > 0`, 6-minute lead by default). Both roles use the same `ShadowCompactionSlot` lifecycle (`conversations/shadow-compaction.ts`): summary runs on the server compaction summary model channel (`ctx.oarHandoffSummarize ?? coordinatorHandoffSummarizer`, never on an exhausted old Worker account), user/assistant turns completing during preparation are selected by budget via `collectIncrementalTurnsSince` and appended via `appendIncrementalTurnsToBrief` at apply time (catching turns that finish after initial preparation), and Briefs are composed by the single `composeRoleHandoffBrief` with `Original task request:` preservation (20,000-char cap) and one deterministic fallback (`deterministicHandoffBrief`). The old three-tier `selectHandoffCompactionTier` policy (`direct` / `resume_then_idle_compact` / `summary` in `handoff-compaction-policy.ts`) is deleted: `assembleHandoffBrief` always calls the configured summary channel for all runtimes (automatic 429 switch no longer passes `summarize` only for Antigravity) and never skips summary below a context ratio. `collectHandoffFacts` no longer truncates to 40 records / 4,000 chars head-first: it selects recent records newest-first within budget (8K `stepLines` for fallback, 24K `summaryTail` with up to 1,200 chars per line for the summary model) and returns them in chronological order so recent constraints survive. Worker shadow and `idle_pre_ttl` compaction (`WorkerCompactionEngine`, scheduled from `machine-session-status.ts` without importing `context.ts`) prepares in background and applies via `applyWorkerShadowHandoff` **only when the session row is still `warm_idle` at `baseRunEpoch`** with no `pendingShip` or pending account/model switch and not superseded — bumping `runEpoch` with CAS, clearing `runtimeSessionId` for a fresh compacted session on a still-usable current account (or a healthy sibling via `workerAccountOnRunner`), preserving queued owner follow-ups via `resolveFollowupEpochRestartInTransaction`, and persisting `metadata.compaction` plus a 10-minute post-apply cooldown. Native session resume itself is unchanged (`openAndBindAdapterLifecycle` / `resumeDisposition`): genuine native `direct-resumed` sessions receive one shared `SYSTEM_QUOTA_CONTINUE_PROMPT` (see `05-oar-runtime-and-harnesses.md`), while `cold-fallback` and `fresh` sessions always receive the full handoff Brief.
   - **Cross-machine shared external identity cooldown**: holds are keyed by `(vendor, normalizedIdentity, quotaGroup)` so exhaustion propagates across runners sharing the same external identity and renewal clears the hold globally.
   - `apps/server/src/services/providers/automatic-account-switch.ts` persists the switch and rolls eligible in-flight sessions over. If every account on that runner is blocked, `apps/server/src/services/providers/quota-wait.ts` parks affected tasks in `building` until the earliest reset timestamp.

## Exhaustion Usage Recap Architecture

When a subscription hits full exhaustion—either rolling onto a standby account (`account_switched`) or parking tasks because nothing can take over (`quota_exhausted`)—Cairn attaches a **zero-token, pure-SQL usage recap** directly inside the conversation timeline.

```mermaid
flowchart LR
  UsageDB["worker_usage_minute + chief_turn_usage (accountId)"] --> Agg["buildAccountQuotaRecap (5h SQL window)"]
  Agg --> Switch["account-switch-effects.ts (account_switched.recap)"]
  Agg --> Park["quota-wait.ts + oar-control-plane-hooks.ts (quota_exhausted)"]
  Agg --> Notify["notifications.ts (Top-2 consumer snippet)"]
  Switch --> Shared["runner-accounts.ts shared schema"]
  Park --> Shared
  Shared --> NativeUI["QuotaRecapDivider.tsx (EventDivider + Collapsible)"]
```

### Why post-exhaustion SQL instead of preemptive model self-summary

- **Zero token overhead**: once a rolling window saturates, Cairn never spends remaining model turns asking a depleted provider to summarize itself.
- **Zero false positives**: idle sessions that finish below the provider ceiling never emit premature warning summaries.
- **Cross-task accuracy**: a single model turn cannot inspect sibling worker tasks sharing the same subscription; the server owns complete `(teamId, vendor, accountId)` attribution in SQLite (`#6341`).
- **One mechanism for both outcomes**: automatic failover and all-accounts-blocked parking reuse the same `quotaUsageRecapSchema` contract and aggregator.

### Delivery, deduplication & native UI invariants

- **Attribution & aggregation**: `token_usage` holds each session's lifetime total, so worker usage is also recorded per minute and `accountId` in `worker_usage_minute` (kept for 24 hours, `apps/server/src/services/providers/worker-usage-minutes.ts`); Coordinator usage comes from `chief_turn_usage`. `apps/server/src/services/providers/quota-usage-recap.ts` (`buildAccountQuotaRecap`, `formatQuotaRecapNotificationSnippet`) aggregates the rolling five-hour window per `(teamId, vendor, accountId)`, returning total tokens, the number of tasks and conversations that used them, account reset metadata, and the Top-3 consumers (`task` or `coordinator`) with share percentages.
- **Shared contract**: `packages/shared/src/records/runner-accounts.ts` defines `quotaUsageRecapSchema`, optional `recap` on `accountSwitchedContentSchema`, and `quotaExhaustedContentSchema`.
- **Deduplication & notifications**: automatic switches attach `recap` inside `apps/server/src/services/providers/account-switch-effects.ts`. Parking writes a `quota_exhausted` notice on the first attempt, at most one per machine and vendor every five minutes. When another account on that runner still has quota (automatic switching is off, that account is paused, or the session cannot move), `exhaustedAccountLabel` names the one account that ran out; otherwise the notice covers every account and, with automatic switching on, `earliestResetAt` is the earliest reset among them. It is written via `apps/server/src/services/providers/quota-wait.ts` and `apps/server/src/services/oar/oar-control-plane-hooks.ts`, while `apps/server/src/services/notifications/notifications.ts` appends the Top-2 consumer snippet to notifications.
- **Native macOS disclosure invariants** (`apps/nsh/src/components/QuotaRecapDivider.tsx`):
  - Renders inline via `EventDivider` with a **constant-width disclosure trigger** (`FoldChevron` rotating beside fixed label text) so clicking never shifts the centered divider horizontally.
  - Expands via native `Collapsible` (`reveal`) with smooth opacity timing that honors `reduceMotion()`, placing inner spacing inside the collapsible content so collapsed rows add zero extra vertical gap.
  - Separates the identity/copy row from the wrapping metadata row, renders exhausted accounts as independent rounded tiles for clean multi-row wrapping on minimum-width windows, and aligns `%` columns across clickable task rows (marked with `chevron-right`) and non-clickable Coordinator rows.

## Single Source of Truth Contracts

| Concern | Canonical Modules | Invariant |
|---|---|---|
| Offered subscription models | `apps/server/src/services/providers/subscription-models.ts`, `provider-model-sources.ts` | Team `subscriptionModels` is the single source of truth for runner-discovered models exposed in routing and pickers |
| Account eligibility gate | `apps/server/src/services/machines/runner-account-eligibility.ts`, `apps/server/src/services/tasks/dispatch-eligibility.ts` | One eligibility predicate governs dispatch, `getModelSources`, `getModelRouting`, and `listLiveModelCatalog` |
| Automatic account switching | `apps/server/src/services/providers/automatic-account-switch.ts`, `automatic-account-switch-eligibility.ts`, `automatic-account-switch-records.ts`, `account-switch-effects.ts` | Switches across eligible accounts on the owning machine when a turn hits a provider limit |
| Limit classification & parking | `apps/server/src/services/providers/quota-classifier.ts`, `quota-wait.ts`, `apps/server/src/services/oar/worker-dispatch-presence-and-quota.ts` | Parked sessions stay visibly `building` rather than failing destructively; live presence heals stale limit rows |
| Exhaustion usage recap | `apps/server/src/services/providers/quota-usage-recap.ts`, `packages/shared/src/records/runner-accounts.ts`, `apps/nsh/src/components/QuotaRecapDivider.tsx` | Pure-SQL rolling five-hour per-`accountId` summary with zero extra model tokens and zero-shift native disclosure |
| Routing rules & defaults | `apps/server/src/services/providers/routing-rules.ts`, `routing-defaults.ts`, `model-routing.ts`, `model-fallback.ts`, `model-pick.ts` | Replaces retired legacy Agent routing; binds project/task roles to machines and models |
| Token usage accounting | `apps/server/src/services/providers/token-usage-cost.ts`, `usage-daily.ts`, `outside-usage.ts` | Records token totals and account attribution for daily usage charts and outside CLI tracking |

## Multi-Account Precedence & Quota Refresh

1. **Per-runner capability accounts** reported directly by the Runner (preserved by `mergeReportedCapabilities`) take precedence over fallback per-machine `provider_credential_state`.
2. **Live healing & global cooldown clear**: Fresh presence heartbeats and probes clear stale limit state and shared `(vendor, normalizedIdentity, quotaGroup)` holds globally so tasks resume without manual database edits.
3. **Refresh modes**: Claude and Codex use passive OAR stream observation plus TTL/backoff refresh; Antigravity uses `vendorQuotaRefreshMode('antigravity') === 'manual'` (`PassiveQuotaRefresh.tla`): no `setInterval` polling and no TTL-driven background probes ever spawn `agy` for it. Narrow usage reads happen only through explicit event triggers gated by `EventQuotaRefresher` (`AntigravityEventQuotaRefresh.tla`).
4. **Event-driven Antigravity usage refresh (`EventQuotaRefresher`)**:
   - **Why not polling or turn-lifecycle probes**: running `agy -p /usage` on a timer, before every dispatch, or after every normal turn end turns autonomous task throughput into mechanical bursts against Google's quota endpoint. Antigravity `/usage` is therefore read only on three bounded events plus pre-park protection:
     - **T1 panel open**: opening Settings Models, drilling into a specific device from the sidebar runner menu (`place-popover-accounts`, targeted via `machineIds`), or opening the macOS tray popover. The client coalesces repeated panel-open requests within 30s into at most one `POST /api/teams/:id/accounts/quota/ensure-fresh`; the sidebar top Refresh All and machines refresh buttons also send `trigger: 'manual_refresh'` alongside login refresh. The endpoint body is `{ trigger?, machineIds?, accountIds? }` (at most 32 `machineIds` and 64 `accountIds`); an explicit empty `machineIds` or `accountIds` array returns `dispatched: 0` and broadcasts no frames, omitted `accountIds` leaves account selection to the runner's gated refresher, and explicit `accountIds` is deduplicated and forwarded on the wire frame.
     - **T2 window foreground**: when a quota surface (Settings Models, open tray popover, or drilled sidebar device view) is visible and the main window regains focus, the client sends `trigger: 'workbench_visible'` only if at least 10 minutes elapsed since the last ensure request.
     - **T3 exhaustion (`exhausted`)**: a turn error frame carrying a quota failure (`isAntigravityTurnQuotaFailure`), a structured stream observation with `rateLimited` or a matching model bucket at `usedPercent >= 100`, or an already-limited account re-observed at exhaustion schedules a single-account refresh after 30s settle, with a 60s minimum interval per account. Sibling healthy accounts are never woken by one account's exhaustion.
     - **Pre-park narrow probe (initial dispatch)**: when initial worker target selection returns `rate_limited` before a task has started (`selectWorkerDispatchRoute`), the server schedules one fire-and-forget `ensure-fresh` for the single top candidate account whose scoped window reset time is earliest or already elapsed (`accountIds` scoped on the wire frame). It is coalesced to at most once per 60s per `(teamId, model)` and never runs when a healthy runner account is selected; periodic `quota-wait` sweeps calling `tryWorkerDispatchRunner` directly do not trigger it. Ties on earliest reset prefer the runner's `activeAccountId`, the wire frame is narrowed to `machineIds: [machineId]` plus `accountIds: [accountId]`, and runner-side 10-minute cooldowns, probe-429 backoff, and concurrency caps still apply because non-`exhausted` triggers never bypass the runner gate.
     - **Server narrow context boundary**: server fan-out and pre-park helpers in `machine-account-quota-ensure-fresh.ts` accept a locally declared `QuotaEnsureContext` (`db: Db` plus minimal `machineHub.isConnected` / `sendToMachine` methods typed with `MachineStreamEvent`) and must never import `context.ts` — not even via `import type` — because `worker-dispatch-core.ts` imports the pre-park probe at runtime and `context.ts` transitively depends back on `worker-dispatch-core.ts` (dependency-cruiser tracks type-only edges, so an `AppContext` type import closed 204 reported cycles). Guarded by `apps/server/test/quota-ensure-context-boundary.test.ts` and `import-cycle-gate`.
   - **Per-account gate & bounded queue**: candidates must be in `signed-in` or `limited` state, untracked/ineligible states are skipped, and in-flight or already-queued accounts deduplicate. Non-exhaustion triggers obey a 10-minute per-account `lastAttemptAt` cooldown (stamped before awaiting so failures and timeouts never retry-storm, widened to 30 minutes after 2 consecutive non-rate failures) with one exception: `hasSettledExhaustedWindowReset` allows a probe once a previously full window's `resetsAt` plus 30s settle has passed. Queue depth is capped at 16 and **concurrency is capped at 2 concurrent `agy` subprocesses per runner** (each scoped to the account's own `OAR_HOME` env via `accountCliEnv`).
   - **Probe `/usage` 429 vs turn 429 are separate**: a 429 on `/usage` itself only backs off future usage probes via `rateLimitTracker` (5m/15m/30m/60m ladder plus `Retry-After` and jitter) and keeps cached bars visible; it never marks an account `limited` or unusable. A turn-level 429 marks quota held and feeds T3.
5. **Passive stream observation (`observeUsage`)**: Antigravity stream frames carrying structured quota fields or standalone quota-reached notices (`extractObservedAccountQuota` -> `extractAntigravityObservedQuota`) update cached windows with zero extra processes. Ordinary assistant text does not carry remaining percentages, so passive observation covers exhaustion/precise `resetsAt` recovery rather than per-turn percentage tracking. Post-login account addition still runs its existing short bounded `quotaPending` poll so newly added accounts populate once without a manual button.
6. **Lazy reset semantics and cache-first surfaces**: `resetsAt <= now` windows are treated as reset by server eligibility (`activeQuotaUsedPercentOrNull`, `isRunnerVendorAccountUsable` via `limitedStateElapsed`) and filtered from client `quotaLines` (epoch/missing reset sentinels with `ms <= 0` are kept). When all cached windows of an account are expired, Settings and sidebar render fixed-slot loading placeholders (with inline header status badges, fixed slot heights documented in `09-clients-realtime-and-local-first.md`) and sidebar/tray never paint expired red bars or `已达上限`/`额度用完` from stale windows: tray shows `同步中` and weekly remaining (`周 N` from non-expired `durationMs === 604_800_000` weekly buckets), and per-account cards never render a manual per-account refresh icon row.
7. **Shared dispatch ports**: Coordinator `dispatch_task` shares `quotaWaitDispatchPorts` with `oarWorkerDispatchOf` so both paths make identical routing and waiting decisions.
8. **Zero-subprocess discovery and publication safety**: Runner capability reporting hydrates unchanged binaries from `ProviderCatalogCache`, keeps non-core and logged-out runtime catalogs `on_demand` (`catalogPolicy: 'core_when_logged_in'`), derives `antigravity`/`codexLogin`/`devin` from the single unified `runtimes` inventory, and retries only genuinely incomplete active runtimes via `probeOneRuntime` without ever calling global `startProbe(true)` or overwriting healthy cached entries on background probe failure (`05-oar-runtime-and-harnesses.md`).

## Industry Comparison & Best Practices for Cairn

Following the repository reference order (Amp, then Paseo, then Orca; subscription/account design aligned with Orca), the table below compares how peer tools handle multi-account switching, runner routing, exhaustion visibility, and drain strategy.

| Dimension | Amp (`ampcode.com/manual`) | Paseo (`getpaseo/paseo`) | T3 Code (`pingdotgg/t3code`) | Orca (`stablyai/orca`) | Cairn |
|---|---|---|---|---|---|
| **Multi-account & rollover** | Manual CLI switch; Model Routing moves across configured connections on limit | Quota Relay rotates across provider/machine accounts to keep active context alive | Isolated `shadowHomePath` credentials; waits for reset today, with community fallback-chain proposals | Isolated provider account homes + opt-in priority-order auto-switch | Per-runner account pool + automatic priority-order failover (`automatic-account-switch.ts`) |
| **Runner / machine routing** | Managed cloud Orbs vs. self-hosted runners; threads stay on their runner | Local client-daemon managing native processes and worktrees | Per-thread local CLI instance | Local machines/worktrees with provider account selection | Multi-machine outbound Runners with warm project affinity and least-busy ranking |
| **Usage visibility & recap** | On-demand CLI (`amp usage --details`) or asking Puck about heavy threads | Provider/relay status visibility | Pooled Usage → Limits view showing rolling and weekly windows | Status bar account switch + community rotation helpers | Inline zero-token pure-SQL `EventDivider` recap on exhaustion + notification Top-2 snippet |
| **Default drain strategy** | Single active account / routed connection | Failover relay rotation | Per-thread instance; reserve-cap proposals | Drain accounts sequentially in priority order | Sequential drain by priority list order (active first, pause opt-out) |

### Cairn best practices

1. **Recap UX**: Pair Amp's thread-level attribution mindset with Cairn's event-driven architecture—emit a zero-token inline SQL summary automatically at exact exhaustion, keeping conversations quiet when healthy and readable when switching or pausing.
2. **Account Drain Policy — why accounts drain sequentially**:
   - **Prompt cache locality**: spreading turns across multiple accounts cold-starts vendor prompt caches and increases total token burn.
   - **Untouched standby reserve & clock discipline**: draining one account first avoids prematurely starting rolling window clocks on backup accounts, keeping a clean reserve for urgent work.
   - **Predictable mental model**: matches Orca's priority-order rollover and T3 Code's explicit fallback chains.

## Known Boundaries & Roadmap

1. **Runner ranking ignores remaining allowance**: `isRunnerEligibleForDispatch` treats account availability as a binary gate (usable vs. blocked), and `pickLeastBusyRunner` ranks eligible runners by warm project affinity, live worker count, and `defaultMachineId`. Weighted SWRR + runner-account co-scoring are tracked in `#7676` and `#7677`.
2. **Cross-machine hot failover when one runner's accounts exhaust (`#6144`)**: Active worker sessions remain pinned to their workspace runner (`sessionWorkspaceOnRunner`). If Runner A exhausts every local account while Runner B still holds usable accounts, the task parks in `building` rather than migrating mid-flight. Backlog issue `#6144` tracks remote hidden draft relay (`refs/cairn/wip/<sessionId>`) so an exiting or throttled runner can push uncommitted work, a second runner can hydrate it and finish the task, and delivery automatically removes the hidden ref.
3. **Cross-vendor logical model pools (Phase 2, deferred)**: Routing a logical model across different vendor pools (for example, failing a `sonnet` request from an exhausted `antigravity` pool to `claude`, or `gpt` to `codex`) is explicitly deferred to Phase 2 (`#7674`).

## Server-Host Accounts

When the server machine also runs local harnesses or signs in through OAuth/device flows, account lifecycle lives in `apps/server/src/services/machines/server-host-accounts.ts` split cleanly across `server-host-accounts-auth.ts`, `server-host-accounts-login.ts`, `server-host-accounts-providers.ts`, `server-host-accounts-store.ts`, and `server-host-accounts-types.ts`.

## Related Decisions

- [Account Routing & Quota Playbook](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/account-routing-playbook.md)
- [02. Coordinator, Tasks & Helper Orchestration](/docs/architecture/02-coordinator-and-tasks/)
- [04. Daemon Runners & Worktree Workspaces](/docs/architecture/04-daemon-runners-and-workspaces/)
- [11. Agent ADE Architecture Comparison](/docs/architecture/11-agent-ade-comparison/)
