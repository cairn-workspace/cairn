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
4. **Stage 4 — Account Selection on the Chosen Runner** (`apps/server/src/services/machines/runner-account-eligibility.ts`, `apps/server/src/services/coordinator/coordinator-account.ts`):
   - Prefers `activeAccountId` whenever `isRunnerVendorAccountUsable` passes for the model's quota group.
   - On confirmed exhaustion with automatic switching enabled, `resolveNextRunnerVendorAccount` advances circularly through the runner's configured priority order (`(fromIdx + 1) % list.length`), skipping paused or blocked entries.
   - `apps/server/src/services/providers/automatic-account-switch.ts` persists the switch and rolls eligible in-flight sessions over. If every account on that runner is blocked, `apps/server/src/services/providers/quota-wait.ts` parks affected tasks in `building` until the earliest reset timestamp.

## Exhaustion Usage Recap Architecture

When a subscription hits full exhaustion—either rolling onto a standby account (`account_switched`) or parking tasks because every local account is blocked (`quota_exhausted`)—Cairn attaches a **zero-token, pure-SQL usage recap** directly inside the conversation timeline.

```mermaid
flowchart LR
  UsageDB["token_usage + chief_turn_usage (accountId)"] --> Agg["buildAccountQuotaRecap (5h SQL window)"]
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

- **Attribution & aggregation**: `token_usage` and `chief_turn_usage` record `accountId`. `apps/server/src/services/providers/quota-usage-recap.ts` (`buildAccountQuotaRecap`, `formatQuotaRecapNotificationSnippet`) aggregates the rolling five-hour window per `(teamId, vendor, accountId)`, returning total tokens, turn counts, account reset metadata, and the Top-3 consumers (`task` or `coordinator`) with share percentages.
- **Shared contract**: `packages/shared/src/records/runner-accounts.ts` defines `quotaUsageRecapSchema`, optional `recap` on `accountSwitchedContentSchema`, and `quotaExhaustedContentSchema`.
- **Deduplication & notifications**: automatic switches attach `recap` inside `apps/server/src/services/providers/account-switch-effects.ts`. Full exhaustion writes a five-minute deduplicated `quota_exhausted` notice on the first parking attempt via `apps/server/src/services/providers/quota-wait.ts` and `apps/server/src/services/oar/oar-control-plane-hooks.ts`, while `apps/server/src/services/notifications/notifications.ts` appends the Top-2 consumer snippet to notifications.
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

## Multi-Account Precedence

1. **Per-runner capability accounts** reported directly by the Runner (preserved by `mergeReportedCapabilities`) take precedence over fallback per-machine `provider_credential_state`.
2. **Live healing**: Fresh presence heartbeats and probes clear stale limit state so tasks resume without manual database edits.
3. **Shared dispatch ports**: Coordinator `dispatch_task` shares `quotaWaitDispatchPorts` with `oarWorkerDispatchOf` so both paths make identical routing and waiting decisions.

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
2. **Account Drain Policy — why sequential drain stays the default**:
   - **Prompt cache locality**: spreading turns across multiple accounts cold-starts vendor prompt caches and increases total token burn.
   - **Untouched standby reserve & clock discipline**: draining one account first avoids prematurely starting rolling window clocks on backup accounts, keeping a clean reserve for urgent work.
   - **Predictable mental model**: matches Orca's priority-order rollover and T3 Code's explicit fallback chains.
3. **When spread / headroom balancing helps**: high parallel worker concurrency bottlenecked by a single account's concurrency/RPM ceiling, or expiring weekly allowances spread across multiple subscriptions. If users need that mode, the clean design keeps **sequential drain** as the default (via drag-ordered priority and per-account pause) and adds at most one orthogonal opt-in pool policy (`drain_first` vs. `balance_headroom`)—or a smarter failover tie-breaker favoring standby accounts whose weekly window expires soonest—without coupling warm repository affinity to aggressive cross-account thrashing.

## Known Boundaries & Roadmap

1. **Runner scoring vs. remaining headroom & drain preference (under discussion)**: Today, `isRunnerEligibleForDispatch` treats account availability as a binary gate (usable vs. blocked), and `pickLeastBusyRunner` ranks eligible runners strictly by warm project affinity, live worker count, and `defaultMachineId`. It does not yet incorporate remaining allowance headroom or offer an opt-in `balance_headroom` pool policy alongside the default sequential drain behavior.
2. **Cross-machine hot failover when one runner's accounts exhaust (`#6144`)**: Active worker sessions remain pinned to their workspace runner (`sessionWorkspaceOnRunner`). If Runner A exhausts every local account while Runner B still holds usable accounts, the task parks in `building` rather than migrating mid-flight. Backlog issue `#6144` tracks remote hidden draft relay (`refs/cairn/wip/<sessionId>`) so an exiting or throttled runner can push uncommitted work, a second runner can hydrate it and finish the task, and delivery automatically removes the hidden ref.

## Server-Host Accounts

When the server machine also runs local harnesses or signs in through OAuth/device flows, account lifecycle lives in `apps/server/src/services/machines/server-host-accounts.ts` split cleanly across `server-host-accounts-auth.ts`, `server-host-accounts-login.ts`, `server-host-accounts-providers.ts`, `server-host-accounts-store.ts`, and `server-host-accounts-types.ts`.

## Related Decisions

- [02. Coordinator, Tasks & Helper Orchestration](/docs/architecture/02-coordinator-and-tasks/)
- [04. Daemon Runners & Worktree Workspaces](/docs/architecture/04-daemon-runners-and-workspaces/)
- [11. Agent ADE Architecture Comparison](/docs/architecture/11-agent-ade-comparison/)
- [ADR-0005: @cairn/shared as the Single Source of Truth](/docs/adr/0005-shared-single-source-of-truth/)
