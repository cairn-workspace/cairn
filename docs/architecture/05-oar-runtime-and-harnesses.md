# 05. OAR Runtime & Harness Boundary

Cairn supports multiple coding-agent harnesses (such as Claude Code, Codex, pi, and ACP-compatible CLIs) without leaking vendor SDK types into the control plane or clients. `packages/oar-runtime` is the single adapter seam over `@botiverse/oar`.

## Boundary Architecture

```mermaid
flowchart LR
  Server["apps/server"] --> Seam["packages/oar-runtime"]
  Daemon["apps/daemon"] --> Seam
  Seam --> Oar["@botiverse/oar"]
  Seam --> Acp["ACP Adapters (packages/oar-runtime/src/acp)"]
  Seam --> Install["Managed Install (managed-install.ts)"]
  Seam --> McpGate["8 KB MCP Result Gate (mcp-result-gate.ts)"]
  Seam --> Catalog["Harness Catalog (packages/shared/src/oar-harnesses.ts)"]
```

Enforced by CI:
- `scripts/gates/oar-boundary-gate.mjs`: blocks direct `@botiverse/oar` or harness-binary leaks outside approved seams and verifies parity with `OAR_HARNESS_CATALOG`.
- `scripts/gates/oar-zero-stale-scan.mjs`: prevents retired OAR symbols from re-entering active code.
- `scripts/ops/quality/oar-drift-audit.mjs`: tracks every upstream `@botiverse/oar` API symbol, runtime member and reported field against `scripts/ops/quality/oar-coverage-manifest.json`. Each is `used`, or `exempt` with its reason. `.github/workflows/oar-drift.yml` compares the installed version with npm daily and keeps one issue.

## Key Modules in `packages/oar-runtime/src/`

| File | Responsibility |
|---|---|
| `adapter.ts` | Core runtime adapter translating Cairn turn intents into OAR sessions and normalized stream events |
| `lifecycle.ts` | Session start, follow-up, steer, stop, and teardown orchestration |
| `stream-mapper.ts`, `record-pump.ts` | Maps vendor stream events into canonical Cairn `StreamRecord` items |
| `harness-registry.ts`, `harness-config-locations.ts`, `harness-fallback.ts` | Discovers installed harnesses, resolves config paths across OSes, and handles fallback routing |
| `managed-install.ts` | Installs and verifies pinned harness versions without requiring manual global installs; gates eager startup model probing to `CORE_STARTUP_CATALOG_RUNTIMES` when `catalogPolicy: 'core_when_logged_in'` is set |
| `runtime-probe-singleflight.ts` | Coalesces concurrent `installation`, `authStatus`, and `listModels` probes per runtime and env scope |
| `account-env.ts`, `provider-auth.ts`, `credentials.ts` | Constructs isolated per-account environment variables and auth checks |
| `mcp.ts`, `mcp-bridge.ts`, `stdio-mcp-proxy.ts` | Exposes Cairn control-plane tools and bridges user-configured stdio/HTTP MCP servers |
| `mcp-result-gate.ts` | Enforces 8 KB response caps with lossless JMESPath filtering, line/substring slicing, `offset`/`nextOffset` chunking, and a 3-strike futility circuit breaker |
| `mcp-tool-economy.ts` | Keeps tool schemas and payload footprints compact to protect model context windows |
| `repo-instructions.ts`, `tui-handoff.ts` | Loads repository `AGENTS.md` / instruction files and supports handing sessions back to interactive TUIs |


**Native resume vs handoff Brief on quota epochs (`packages/shared/src/prompts/quota-continue.ts`, `input-record.ts`, `adapter-lifecycle-open.ts`, `adapter.ts`)**: `openAndBindAdapterLifecycle` reports `resumeDisposition` (`direct-resumed`, `cold-fallback`, or `fresh`). Direct native resume preserves `(runtime, accountId)` per `WorkerResumeAndEmptyCommit.tla` and already carries full conversation history in the native session, so whenever `direct-resumed` coincides with an automated quota continuation origin (`isQuotaContinueOrigin`: `kind: 'automation'` and `source` equal to `SYSTEM_INPUT.quotaSwitched.source` (`quota-switched`) or `SYSTEM_INPUT.quotaResumed.source` (`quota-resumed`)) the adapter sends one shared short continue prompt `SYSTEM_QUOTA_CONTINUE_PROMPT` instead of re-sending the full Brief and re-warming prompt cache; there is no separate prompt branch per quota source. Any `cold-fallback` or `fresh` open, and any prompt with a non-quota origin (such as user or queued owner follow-up text), still receives `ownedFirstTurnPromptGuidanceForRuntime` over the complete `input.prompt` unmodified.


## Capability Discovery Invariants

Runner capability discovery follows Paseo (`getpaseo/paseo`: `provider-snapshot-manager.ts`, `provider-catalog-cache.ts`, `provider-refresh-schedule.ts`, `provider-manifest.ts`) and Pi (`ModelRegistry` zero-subprocess startup) rather than concurrency-capped cold spawns:

1. **Single probe owner (no duplicate cold-spawns)**: `apps/daemon/src/runtime/oar/presence-capabilities.ts` derives `antigravity`, `codexLogin`, and `devin` from the unified `runtimes` inventory when `probeRuntimes` is the owner (or when hydrated from cache) instead of running separate `probeAntigravity` / `probeCodex` / `probeDevin` probes in parallel with `probeAllManagedRuntimes`. `probeInstalledSkills` goes through `singleFlightRuntimeProbe`, and `apps/daemon/src/runtime/oar/runner-accounts/host-login.ts` shares the same single-flight probe keys and host discovery cache so startup never spawns a redundant third copy of each CLI.
2. **Zero-subprocess disk hydration and `on_demand` catalogs for heavy or unused CLIs**: On startup, `ProviderCatalogCache` (`apps/daemon/src/runtime/oar/provider-catalog-cache.ts`) hydrates entries whose binary fingerprints still match with zero subprocesses. For non-core or heavy runtimes (outside `CORE_STARTUP_CATALOG_RUNTIMES`: `claude`, `codex`, `antigravity`, `opencode`, `pi`) and logged-out runtimes, `probeManagedRuntime` with `catalogPolicy: 'core_when_logged_in'` checks installation and auth cheaply and defers catalog refresh to `on_demand` instead of spawning live ACP servers (which can boot user MCP servers such as `@browsermcp/mcp` or `@playwright/mcp`). Signed-in runner account probes still enumerate `listModels` for auth state and report the mapped list on `accounts[vendor].accounts[].models` (`mapRuntimeModels` in `managed-install.ts`), retained in memory across probe skips until sign-out, suspension, or identity change, so `modelSources` can fall back to account models without adding startup ACP spawns.
3. **No global 15s `startProbe(true)` retry storm**: `scheduleIncompleteRetry` never calls `startProbe(true)` (`forceRefresh = true`) to bypass `ProviderCatalogCache` across every runtime. `presenceProbeIncomplete` excludes logged-out or unavailable `devin`, `unsupported` auth reasons (such as `minimax-code`), runner-only vendors, and non-core `on_demand` runtimes without models. When an active runtime is genuinely incomplete, retry calls `probeOneRuntime` only for that runtime. Background refresh uses `ProviderRefreshSchedule` (30-minute staggered single-provider refresh) with Paseo's `decidePublication` rule so background failures or timeouts never overwrite an existing good cached entry.

## The 8 KB MCP Result Gate

Unbounded tool outputs silently degrade coding-agent reasoning and burn context budgets. `packages/oar-runtime/src/mcp-result-gate.ts` intercepts gated MCP tool outputs and enforces a uniform contract:

1. **Compact default**: Responses exceeding 8 KB are truncated deterministically with diagnostic metadata pointing to the exact query/cursor parameters.
2. **Lossless drill-down**: Callers can pass JMESPath expressions, line ranges, substring searches, or `offset` / `nextOffset` cursors to inspect any slice without losing bytes.
3. **3-strike futility circuit breaker**: If an agent repeats ineffective queries against the same large output three times, the gate halts the loop with an explicit corrective message.

## Harness-Aware 3-Tier MCP Tool Loading & Role-Scoped Naming

Every harness in `OAR_HARNESS_CATALOG` (`packages/shared/src/oar-harnesses.ts`) declares its `mcpLoadingTier`, eliminating heuristic guesswork and double lazy-loading:

1. **Type A (`native_always_load`, Claude Code)**: `buildEconomyToolsList` emits all permitted tools and tags L1 built-in tools (`alwaysLoad: true`) with `_meta["anthropic/alwaysLoad"]: true`, propagated end-to-end across both the stdio Unix-socket bridge and the HTTP bridge (`@botiverse/oar/mcp` `serveMcpTools`). `oarWorkerSessionOptions` sets `ENABLE_TOOL_SEARCH=true` when L2 deferred Connector tools exist and omits it when zero L2 tools are mounted.
2. **Type B (`native_lazy_list`, Antigravity)**: `buildEconomyToolsList` emits a flat permitted tools list only while within the direct budget (`<= DEFAULT_MAX_DIRECT_TOOLS = 20` and `< DEFAULT_MAX_DIRECT_SCHEMA_BYTES = 30 KB`), and switches to `[...alwaysLoadTools, mcp_search_tools, mcp_call_tool, ...]` whenever deferred tools exceed that budget so `agy` MCP preload finishes well under its 10s timeout without dumping 80+ connector schemas or >64-char names.
4. **Host-tools open readiness gate (`adapter-host-tools-readiness.ts`, `mcp.ts`, `adapter-lifecycle-open.ts`)**: Before sending any business `session/prompt` on a session backed by the Unix-socket `hostToolsBridge`, `ensureHostToolsReadyAfterOpen` verifies that `tools/list` completed before the open/resume RPC resolved (`lastToolsListCompletedAt() <= openResolvedAt`). Because `agy` returns `session/resume` success after a 10s MCP preload timeout and permanently omits late-arriving MCP servers from the session tool table, an unready open is disposed and reopened once; if still unready, no business prompt is sent, a `host_tools_unavailable` lifecycle event (`reason: 'mcp_preload_not_ready'`) is recorded, and `HostToolsUnavailableError` fails the run as retryable `runtime_exited`.
3. **Type C (`eager_needs_search`, all other MCP-capable harnesses)**: `buildEconomyToolsList` deterministically lists all L1 built-in tools (`alwaysLoad: true`) directly and places L2 deferred Connector tools behind `mcp_search_tools` / `mcp_call_tool` whenever `>= 1` L2 tool exists (emitting zero search meta-tools when zero L2 tools exist).

L1 pinning is curated per role, never a blanket `alwaysLoad: true` map over every built-in:

- **Coordinator**: L1 pins at most 16 core orchestration built-ins (defined explicitly in code by a named core tool set). Settings control-plane tools, history/docs/thread search helpers, and other low-frequency management tools are L2 (`alwaysLoad: false`).
- **Helpers**: only `call_helper`, `wait_helpers`, `merge_helper`, and `list_helpers` are L1; `send_helper`, `answer_helper`, `stop_helper`, and `list_helper_options` are L2, and invalid-argument errors include valid runtime/model options inline where practical.
- **Reachability and ACL**: L2 discovery indexes deferred host built-ins as well as external Connectors, and `allowedTools`, `readOnly`, and `allowedSecretNames` ACLs are enforced identically on `tools/list` and `tools/call` regardless of whether a tool is L1 or L2.

Role-scoped Cairn MCP server names (`cairn-coordinator`, `cairn-worker`, `cairn-helper`, `cairn-helper-ro`, plus legacy `cairn`) are centralized in `CAIRN_MCP_SERVER_NAMES` and `isCairnMcpServerName()` in `packages/shared/src/tool-call.ts` so trace parsers and tool-call unwrappers recognize every role surface from one SSOT.

## Coordinator ACP Tool Policy

ACP v1 has no `disallowedTools` or `appendSystemPrompt` session option (`ACP_REFUSED_SESSION_OPTIONS`), so `Coordinator` tool boundaries on ACP runtimes are enforced inside `packages/oar-runtime/src/acp/` rather than by passing `disallowedTools` to the agent CLI:

1. **Mounted-MCP allowlist on `session/request_permission`**: `prepareCoordinatorNativeOpen` (`apps/server/src/services/coordinator/oar-coordinator-runtime.ts`) attaches `toolPermissionPolicy` (`{ kind: 'mcp-server-allowlist', allowedServerNames }`) via `withAcpToolPermissionPolicy` to the ACP `SessionOptions`. `allowedServerNames` comes from the exact `mcpServers` mounted for that session and rides through `openKernelAcpSession` (`oar-client.ts`) into `AcpSessionRuntime.openSession` (`adapter.ts`) for initial opens, native resumes (`session/load`), and append-fallback reopens; the internal field is never sent in ACP RPC params. `acpClientRequestHandler` (`wire-helpers.ts`) approves (`allow_once`) only `toolCall.title` values matching `<allowedServer> / <toolToken>` exactly (`isAllowedAcpMcpToolTitle`: non-empty single-token tool segment, no whitespace or nested `/`). It answers `reject_once` (`cancelled` if no reject option exists) to everything else: native `Write`/`Edit`, lookalike server prefixes, or unmounted tools. Denial returns a `permission_denied` tool result to the model inside the same turn so it can delegate via `dispatch_task`; Cairn never calls `session/cancel` for policy denials because `session/cancel` aborts the whole turn. When `toolPermissionPolicy` is omitted (Worker ACP sessions), `evaluateWorkerActionSafety` and `permissionPolicy` behave exactly as before.
2. **Permission mode floor (`default`)**: In Doubao ACP, `bypass_permissions` unmounts the tool guard entirely and `plan` blocks non-read-only actions such as `dispatch_task`. When `toolPermissionPolicy` is active, `openAcpLiveSession` enforces `currentModeId === 'default'` (`_permissions: 'ask_always'`) after both `session/new` and `session/load` (tracked live via `current_mode_update` notifications), switching mode via `session/set_config_option` / `session/set_mode` if needed and throwing `AcpOpenError` if the agent refuses to leave `bypass_permissions` or `plan`. Mode-switch RPCs have a 5s timeout and fail closed to `AcpOpenError`. Because ACP `modes` is optional, an agent that never reports a `currentModeId` is treated as modeless (only `request_permission` callbacks govern its tools, which the allowlist still gates); Cairn never sends `session/set_mode` to a modeless agent so mock/minimal ACP clients cannot hang session open.
3. **MCP mount failure fails closed**: `sendAcpSessionOpenWithDoubaoFallback` normally retries `session/new` with `mcpServers: []` when Doubao's `doubao_mcp_helper` fails to start. Under Coordinator `toolPermissionPolicy` (`forbidMcpFallback: true`) it throws `AcpOpenError` with helper diagnostics instead, so Coordinator never boots with zero Cairn MCP tools while its system prompt assumes `dispatch_task` exists.
4. **Native tool audit persistence & evaluation observation**: Canonical non-MCP ACP `tool_call` events on policy-guarded Coordinator sessions (`managed.runtime === 'acp'`; non-colon `callId`, non-MCP tool title, excluding Cairn `TOOL_NAMES` and inline question tools — `native-tool-audit.ts`) are persisted and updated in `turn-execution.ts` via `upsertChiefMessage` as `kind: 'toolcall'` rows (`call.id` prefixed `native-acp-`, `isError` reflecting denied/failed results) and published over `convHub`. Other runtimes (such as `pi`) keep their existing turn-persistence behavior unchanged. Previously native tool calls only refreshed transient `publishActivity` and OTel spans, so they disappeared when the turn ended. Merging these `native-acp-` cards into `obs.toolCalls` in `eval/suites/coordinator/runner.ts` so `mustNotCallTools` can observe native attempts is tracked in the companion eval-only PR so this production change does not mix `eval/` files.
5. **Kernel write wall for Bash bypasses on macOS (Seatbelt)**: Doubao ACP classifies `Bash` with `approvalHandling: 'runtime'` and auto-approves commands that stay inside its inner sandbox (such as `cwd` writes) without sending `session/request_permission`; in live probes the model responded to `Write` `reject_once` by falling back to `Bash` `echo` and `python3` to write the file. For `toolPermissionPolicy` sessions on macOS where `/usr/bin/sandbox-exec` exists, `connectAcpAgent` (`adapter.ts`) wraps the entire `doubao acp serve` child launch in `/usr/bin/sandbox-exec -p <profile>` (`buildAcpWriteDenySandboxProfile` in `wire-helpers.ts`) with `(allow default)` plus `(deny file-write* (subpath "<realpath>"))` for the session `cwd` and any `protectedWritePaths`. Seatbelt denies override inner sandbox allowances and inherit monotonically across `fork`/`exec`, so shell `echo` and `python3` attempts to write under `cwd` fail with kernel `EPERM` while model network calls, keychain access, Doubao state directories, and Unix-socket MCP traffic keep working. When a shell command does request sandbox escalation, Doubao sends `session/request_permission` (`title: 'Bash'`) which the allowlist also rejects. Non-macOS hosts without `sandbox-exec` return `null` from the profile builder and rely on the `request_permission` allowlist plus prompt role boundaries for shell commands; do not claim kernel write protection on non-Seatbelt platforms. Note that inner-sandboxed Bash auto-approved inside Doubao's own inner sandbox can still create new files inside Doubao's per-agent scratch directory under `agent_mode` (inner IPC sockets and file creation share the Seatbelt `file-write-create` permission, so denying that tree stalls inner sockets); this residual is tracked in #8085.

## Related Decisions

- [06. Models, Accounts, Quota & Routing](./06-models-accounts-and-routing.md)
- [07. Storage, Memory, AutoDream & Skills](./07-storage-memory-and-skills.md)

## Per-Session MCP Support Invariant

Every Cairn-managed harness in `OAR_HARNESS_CATALOG` must support per-session MCP server attachment (`mcpServers`). Harnesses that refuse `mcpServers` are excluded from Cairn rather than maintained under a separate non-MCP tier. Rolling-upgrade guards filter retired runtime entries out of `machine.capabilities` (`runtimes`/`harnesses`), daemon `ProviderCatalogCache`, and historical session control routes.
