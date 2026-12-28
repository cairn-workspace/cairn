# 06. Models, Accounts, Quota & Routing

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
4. **Stage 4 — Account Selection on the Chosen Runner** (`apps/server/src/services/machines/runner-account-eligibility.ts`, `apps/server/src/services/coordinator/coordinator-account.ts`, governed by [`docs/ops/account-routing-playbook.md`](../ops/account-routing-playbook.md)):
   - **Strict non-subscription fence**: automatic rotation applies only to subscription accounts and never spills into metered/PAYG API keys.
   - **Stickiness (`StaysWhileUsable`) vs opening selection**: bound sessions keep their current account while usable to preserve Prompt Cache. Opening selection (`order` sequential drain or SWRR `weight` with live in-flight session penalty) runs at cold start and on cache-cleared Coordinator `handoff` compaction reopens unless manually pinned.
   - **Coordinator headroom reserve (`85%`)**: workers soft-yield when an account reaches the reserve threshold and another non-reserved usable spare exists, preserving headroom for interactive Coordinator turns.
   - **Anti-thrashing & failover**: on confirmed exhaustion with `automaticAccountSwitching` enabled (default-on), failover tracks `triedAccountIds`, caps switches at `MAX_ACCOUNT_SWITCHES_PER_TURN = 2`, enforces a 30-second vendor circuit breaker, isolates holds strictly to `(vendor, quotaGroup)`, and re-validates via CAS so paused or removed accounts are never selected. Post-429 summaries run only on `nextAccount` or a lightweight `compaction` model; Worker 429 rotation unifies onto `handoffOarSession` (with `git diff --stat`), and `warm_idle` sibling sessions switch lazily on the next owner message rather than restarting eagerly.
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

### Outside usage incremental parse cache (#7858)

- **Persistent cache (`packages/oar-runtime/src/usage/parse-cache.ts`)**: the daemon-private SQLite file (`<daemon home>/outside-usage-cache.db`) holds `file_state` (tool, path, ino, size, mtime, committed byte `offset`, 64-byte `guard_hash` before that offset, parser `mode`, Codex `last_total`) and `usage_records` (`tool` + `dedupe_key` primary key, file, at, model, folder, provider, counts). Daily totals are always recomputed from records (`rowsSince`), never stored as truth; a `PRAGMA user_version` mismatch recreates the schema.
- **Appendable JSONL (Claude, Codex `.jsonl`)**: each file commits records and file state in one transaction. A file whose `(ino, size, mtime)` fingerprint is unchanged is skipped; if the file shrank or the guard hash before the saved offset changed, its records are reset and it is re-read from byte 0; otherwise reading resumes at the last committed newline. An unterminated trailing line is parsed best-effort without advancing `offset`, so it is read again once its newline arrives. Files modified within the last 2 s are read but their state is not saved, leaving them to be re-read on the next pass. A failed file transaction rolls back and keeps its previous state for retry.
- **Non-appendable stores (Codex `.jsonl.zst`, OpenCode `opencode.db`, Antigravity `*.db`)**: skipped when their fingerprint is unchanged; on change the file's records are deleted and rebuilt wholesale inside one transaction. Codex switches per file from cumulative `token_count` deltas (`count:${sessionId}:${timestamp}:${total}`) to `token_usage_record.response_id` once a record exists, dropping the cumulative rows for that file.
- **Missed-day backfill (`apps/daemon/src/usage/outside-usage-reports.ts`)**: the daemon remembers `{ lastReportedAt }` in `<daemon home>/outside-usage-report.json` after each successful report and starts the incremental 30-minute scan from `min(midnightDaysAgo(1), startOfDay(lastReportedAt))`, so days missed while offline or unreachable are reported again.
### Outside usage server corrections (#7858 PR 3)

- **Replace by `reportedAt` (`apps/server/src/services/providers/outside-usage.ts`)**: `outside_usage.reportedAt` records when the reporting daemon produced the batch (`machineOutsideUsageBodySchema.reportedAt`, sent by `MachineClient.outsideUsage`). For each `(machineId, tool, date)` group, a report with a strictly newer `reportedAt` replaces the stored rows even when it counts fewer tokens (downward corrections from rescans). A report with an older `reportedAt` (delayed offline backfill) is ignored; an equal `reportedAt` (retry of the same batch) or an untimestamped legacy report (`reportedAt = 0`) replaces only when the new total is not smaller and no newer timestamped report is stored.

### Outside usage fields, cost and tool breakdown (#7858 PR 4)

Tools breakdown rows render `<EngineMark runtime={tool.id}>` (reusing `engineBrand`, where `antigravity-acp` resolves to the `antigravity` mark) rather than a generic terminal icon.

- **Claude fields (`packages/oar-runtime/src/usage/outside-usage.ts`, `parse-cache.ts`)**: Claude assistant rows record `output_tokens_details.thinking_tokens` (a subset of output tokens, never added to output again), `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens` (informational split of `cacheWrite`), plus `speed` and `service_tier`. Cache schema version `2` persists `cost_usd`, `thinking`, `cache_write_5m`, `cache_write_1h`, `speed`, `service_tier` and rebuilds older caches automatically via `PRAGMA user_version`.
- **`cost-state` snapshots**: Claude `type: "cost-state"` lines carry cumulative session-per-model `modelUsage[model].costUSD` but no `cwd` and would duplicate assistant tokens if summed. Each file's collector keeps the maximum `costUSD` per `(sessionId, model)` and emits zero-token cost records (`dedupeKey = "cost:{sessionId}:{model}"`, timestamped at the file's latest assistant event or `startTime`, inheriting the file's `cwd`). Cache upserts prefer larger token totals then larger `cost_usd`, so repeated snapshots never accumulate cost. Rows merge in the daily `(tool, provider, date, model, project)` aggregate; `speed` / `service_tier` attach only when uniform across the group. OpenCode `tokens.reasoning` is also surfaced as `thinking`.
- **Server storage and cost (`apps/server/src/db/schema/machines.ts`, `services/providers/outside-usage.ts`, `usage-daily.ts`)**: migration `0377` adds nullable `costUsd` (`real`), `thinking`, `cacheWrite5m`, `cacheWrite1h` (`integer`) and `speed`, `serviceTier` (`text`) columns to `outside_usage`. `dailyUsage` merges outside `tools` (`Record<string, number>` of tokens by tool id), `thinking`, `cacheWrite5m` and `cacheWrite1h` into `DailyUsageDay`. For `day.cost`, exact Claude `costUsd` wins; otherwise the row's tokens are priced from the model catalog (`catalogModelCost(outsideRowProvider(row), row.model)` + `costFromRates`) and summed into `cost` even on outside-only days.
- **Usage page (`apps/nsh/src/components/UsageSection.tsx`, `lib/usage-model.ts`)**: breakdown tabs include **Tools** (`usage.tab.tools`, `outsideToolLabel` mapping tool ids to display names); **Types** lists thinking separately and annotates cache-write with its 5m / 1h split. Because outside usage now contributes cost, `costCoverage` no longer forces `partial` solely from `outside > 0`; partiality still reflects unpriced active days or small per-million totals.

### Cross-machine dedupe, timezone folding and project attribution (#7858 PR 5)

- **Session identity and hour buckets (`packages/oar-runtime/src/usage/outside-usage.ts`, `parse-cache.ts`)**: every outside record carries `sessionId` (Claude `sessionId` or file stem fallback, shared with its `cost-state` pseudo-records so cost and tokens of a session share one key; Codex `session_meta.payload.id` or rollout filename stem; OpenCode `session_id`; Antigravity database filename stem). Parse cache version `3` persists `session_id` and rebuilds older caches. Scanner rows are grouped by `[tool, provider, model, project, originKey]` where `originKey = sha256(tool:sessionId).slice(0,32)` (fallback `tool:folder:hostDay` when no session id exists). `originKey` deliberately omits `day` so partial syncs that first copy only part of a session still produce the same session key. Each row carries `hours` keyed by hour-start epoch milliseconds (`YYYY-MM-DD` `date` on the wire is the UTC day of the group's earliest hour so it is deterministic across reporter timezones). On real local data this session-level grouping yields ~756 rows, far under the 50,000-row report limit.
- **Cross-machine dedupe and timezone folding (`apps/server/src/services/providers/outside-usage.ts`, `usage-daily.ts`)**: migration `0378` adds `originKey` (`notNull().default('')`, appended to `outside_usage` primary key so multiple sessions of the same day/model/project coexist) and nullable JSON `hours`. Reading expands the SQL date filter by ±2 days to catch rows whose UTC `date` straddles the query window, then keeps rows having at least one hour bucket inside the window dates (`rowInUsageWindow`). `dedupeOriginRows` dedupes identical sessions synced across machines: all rows of one `originKey` are attributed to a single machine — the one with the larger total token count for that session (ties broken by lexicographically smaller `machineId`) — rather than summing duplicates; rows without `originKey` pass through unchanged. With `hours` and query `tz`, each bucket folds into `localDay(hourMs, tz)` and only window `dates` accumulate into `DailyUsageDay` (tokens, models, projects, machines, tools, thinking, 5m/1h cache-write and cost); exact `costUsd` hours are never double-counted with catalog estimates for the rest of that exact-priced session, and non-exact hours are priced by catalog rates. Rows without `hours` fall back to `row.date`. `projects` / `models` provider and folder maps use the same window-filtered rows so out-of-window days do not leak extra entries.
- **Project attribution (`usageProjectName`)**: `normalizeFolder` expands `~/` and resolves `user@alias:path` / `alias:path` prefixes whose host matches a non-wildcard `Host` entry in `~/.ssh/config`. `repositoryName` walks up to 48 parents (even outside `userHome`, with filesystem errors guarded) looking for `.git`: directories resolve directly, `.git` files resolve `gitdir:` (relative to containing directory) and prefer `<gitdir>/commondir` (falling back to matching the `/.git` root in the gitdir path), returning the owning checkout directory name for worktrees. For folders without a readable `.git` (deleted worktrees), names resolve deterministically: `scratch-workspaces`, `eval-cli-work-*` → `eval-workspaces`, `swarm-*-<hex>` → `swarm-tasks`, `.herdr/worktrees/<repo>/...` and other `<name>/worktrees` or `<repo>-worktrees` / `<repo>-lanes` paths → owning repo name, `.claude/worktrees/<id>` → parent segment before `.claude` (skipping generic segments such as `src`/`apps`). Temporary roots (`/tmp`, `/private/tmp`, `/var/folders`) and generated leaf names (UUIDs, hex ids, `agent-<hex|uuid>`, `workspaces/<id>`, `worktrees`, leading-dot segments) return `''` instead of naming a project after a temporary or task directory; user home root itself is also `''`.

### Additional local agent stores and WAL-safe DB reads (#7870)

- **Four extra stores in `scanOutsideUsage` (`packages/oar-runtime/src/usage/outside-usage.ts`)**: alongside `claude`, `codex`, `opencode` and `antigravity` (CLI), `scanOutsideUsage` also ingests `devin`, `codebuddy`, `grok` and `antigravity-acp`. All of them use the shared `OutsideUsageCache`, `ownedByCairn` folder filtering, per-session `originKey` and `hours` buckets from #7858, with `outsideToolLabel` mapping `devin`/`codebuddy`/`grok` to their names and `antigravity-acp` to `Antigravity (ACP)`.
- **Devin CLI (`~/.local/share/devin/cli/sessions.db`, ~4.5 GB on heavy machines)**: read directly with `{ readOnly: true }` (never whole-file copied). Fingerprint combines main DB size and mtime with `-wal` size and mtime so WAL commits invalidate the skip. Instead of re-reading the whole DB on each pass, `file_state.mode = 'rowid'` stores the last `m.row_id` in `lastTotal` and queries keyset pages of `2000` rows (`WHERE m.row_id > ? ... ORDER BY m.row_id LIMIT 2000`, yielding to the event loop between pages). Records carry `sessionId = message_nodes.session_id`, `folder = sessions.working_directory`, `model = sessions.model` (fallback `metadata.generation_model` or `devin`), disjoint Devin counts (`input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens` — `input_tokens` already excludes `cache_read_tokens`, which sums into `context_input_tokens`), `at` from ISO `metadata.created_at` (fallback numeric `created_at` seconds) and `provider = 'devin'`. Dedupe uses `message_id` (fallback `request_id`) so duplicate `message_nodes` rows of the same message count once; `(tool, dedupe_key)` cache upserts make incremental passes idempotent. A changed `ino` or non-`rowid` state rebuilds that file's rows.
- **CodeBuddy (`~/.codebuddy/projects/*/*.jsonl`)**: appendable JSONL via `scanAppendableFile`. Token blocks live at `providerData.usage` (not top-level `usage`) with model `providerData.model`, deduped per request by row `id` (fallback `providerData.messageId` — `conversationRequestId` is a user turn that spans multiple model calls and is never used as a dedupe key). `inputTokens` is OpenAI-style inclusive of cached tokens, so `cacheRead` (sum of `inputTokensDetails[].cached_tokens`) is subtracted out (`input = max(0, inputTokens - cacheRead)`), `thinking` is the `outputTokensDetails[].reasoning_tokens` subset of `outputTokens`, `provider = 'codebuddy'`.
- **Grok CLI (`~/.grok/sessions/.../updates.jsonl`)**: appendable JSONL reading only `_x.ai/session/update` entries with `sessionUpdate === 'turn_completed'`. One record is emitted per `modelUsage` model key (fallback `update.model` or `grok`), deduped by `prompt_id:modelName` (fallback `_meta.eventId`). `inputTokens` is the full prompt including `cachedReadTokens` and `cacheCreationTokens` (subtracted out like Codex); `reasoningTokens` is already inside `outputTokens` and only recorded as `thinking`. `costUsdTicks` is **10^10 ticks per USD** (verified from Grok's own binary CLI documentation, matching `total_cost_usd: 0.01268905` ↔ `total_cost_usd_ticks: 126890500`) and becomes `costUsd = ticks / 1e10` only when `costIsPartial !== true` (partial/missing costs are left unpriced so the server's catalog estimate handles them rather than trusting partial USD). Timestamps use `_meta.agentTimestampMs` (fallback `timestamp` seconds). Project folder comes from sibling `summary.json` `info.cwd`, falling back to URL-decoded parent directory name when absolute.
- **Antigravity ACP (`~/.gemini/antigravity-acp/conversations/*.db`) and WAL-safe reads (`sqlite-wal.ts`)**: `scanAntigravityDir` runs over both CLI (`tool = antigravity`) and ACP (`tool = antigravity-acp`) conversation directories, sharing `agyReplies` protobuf decoding (`gen_metadata` / `steps` / `trajectory_metadata_blob`) with `provider = 'antigravity'` and `sessionId` = DB filename stem; `dedupeKey` includes the full DB path so the two stores never collide. Most ACP `.db` files are 416 KB metadata-only shells with zero `gen_metadata` rows and naturally contribute zero. Live Antigravity SQLite files with a non-empty `-wal` file are read via `withWalDatabase` (`packages/oar-runtime/src/usage/sqlite-wal.ts`): the `.db` and `-wal` files are copied to a private `mkdtemp` directory, opened read-only there (SQLite rebuilds `-shm` from the copied WAL, picking up uncheckpointed commits without ever opening the source DB for write), and the temp directory is always removed in `finally`.

## Single Source of Truth Contracts

| Concern | Canonical Modules | Invariant |
|---|---|---|
| Offered subscription models | `apps/server/src/services/providers/subscription-models.ts`, `provider-model-sources.ts` | Team `subscriptionModels` is the single source of truth for runner-discovered models exposed in routing and pickers |
| Account eligibility gate | `apps/server/src/services/machines/runner-account-eligibility.ts`, `apps/server/src/services/tasks/dispatch-eligibility.ts` | One eligibility predicate governs dispatch, `getModelSources`, `getModelRouting`, and `listLiveModelCatalog` |
| Automatic account switching | `apps/server/src/services/providers/automatic-account-switch.ts`, `automatic-account-switch-eligibility.ts`, `automatic-account-switch-records.ts`, `account-switch-effects.ts` | Switches across eligible accounts on the owning machine when a turn hits a provider limit |
| Limit classification & parking | `apps/server/src/services/providers/quota-classifier.ts`, `quota-wait.ts`, `apps/server/src/services/oar/worker-dispatch-presence-and-quota.ts` | Parked sessions stay visibly `building` rather than failing destructively; live presence heals stale limit rows |
| Exhaustion usage recap | `apps/server/src/services/providers/quota-usage-recap.ts`, `packages/shared/src/records/runner-accounts.ts`, `apps/nsh/src/components/QuotaRecapDivider.tsx` | Pure-SQL rolling five-hour per-`accountId` summary with zero extra model tokens and zero-shift native disclosure |
| Routing rules & defaults | `apps/server/src/services/providers/routing-rules.ts`, `routing-defaults.ts`, `model-routing.ts`, `model-fallback.ts`, `model-pick.ts` | Replaces retired legacy Agent routing; binds project/task roles to machines and models |
| Token usage accounting | `apps/server/src/services/providers/token-usage-cost.ts`, `usage-daily.ts`, `outside-usage.ts`; `packages/oar-runtime/src/usage/parse-cache.ts`, `apps/daemon/src/usage/outside-usage-reports.ts` | Records token totals and account attribution for daily usage charts and outside CLI tracking; scans reuse the daemon-private parse cache and backfill missed days, and `outside_usage` replaces per `(machineId, tool, date)` by `reportedAt` so downward corrections apply while stale offline backfill is ignored; PR 4 adds cost/thinking/cache-TTL/tool columns and `DailyUsageDay.tools` cost/token rollups; PR 5 adds per-session `originKey` cross-machine keep-larger dedupe, `hours` timezone-local folding and git/SSH-aware project attribution; #7870 adds Devin/CodeBuddy/Grok/Antigravity ACP stores with row_id cursor, cache-excluded input and 1e10 tick cost rules |

## Multi-Account Precedence & Quota Refresh

1. **Per-runner capability accounts** reported directly by the Runner (preserved by `mergeReportedCapabilities`) take precedence over fallback per-machine `provider_credential_state`.
2. **Live healing & global cooldown clear**: Fresh presence heartbeats and probes clear stale limit state and shared `(vendor, normalizedIdentity, quotaGroup)` holds globally so tasks resume without manual database edits.
3. **Refresh modes**: Claude and Codex use passive OAR stream observation plus TTL/backoff refresh; Antigravity uses Paseo-aligned `refresh: "manual"` (no blind 60-minute background polling) with per-account single-flight force refresh and retained-cache error reporting (`docs/tla/runtime/PassiveQuotaRefresh.tla`).
4. **Shared dispatch ports**: Coordinator `dispatch_task` shares `quotaWaitDispatchPorts` with `oarWorkerDispatchOf` so both paths make identical routing and waiting decisions.
5. **Zero-subprocess discovery and publication safety**: Runner capability reporting hydrates unchanged binaries from `ProviderCatalogCache`, keeps non-core and logged-out runtime catalogs `on_demand` (`catalogPolicy: 'core_when_logged_in'`), derives `antigravity`/`codexLogin`/`devin` from the single unified `runtimes` inventory, and retries only genuinely incomplete active runtimes via `probeOneRuntime` without ever calling global `startProbe(true)` or overwriting healthy cached entries on background probe failure (`05-oar-runtime-and-harnesses.md`).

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

- [Account Routing & Quota Playbook](../ops/account-routing-playbook.md)
- [02. Coordinator, Tasks & Helper Orchestration](./02-coordinator-and-tasks.md)
- [04. Daemon Runners & Worktree Workspaces](./04-daemon-runners-and-workspaces.md)
- [11. Agent ADE Architecture Comparison](./11-agent-ade-comparison.md)
