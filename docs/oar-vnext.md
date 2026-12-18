# Cairn OAR vNext Architecture and Phased Task DAG Plan — record, 2026-12-06

> **Status**: Comprehensive architecture & execution plan aligned with owner decisions (2026-12-06). Repository facts below are current as of this date; everything under Phases 0–5 is a target and is not in the tree yet.
> **Supersedes**: the earlier `hc` Phase 4 cross-machine retirement plan (this plan retires the `hc` PTY path in Phase 3) and the temporary self-use convergence scope freeze.
> **Reference anchors**: Verified against `@botiverse/oar@0.145.0` contracts/runtimes, `@cpajs/cpa@0.1.0`, and `0xfe-project/eta` (`eta-runtime-oar`, `eta-runtime-acp`, `eta-runtime-kit`, `eta-server`, `eta-harness`, `apps/eta`).
> **Core Goal**: Build a 24/7 personal general-purpose Agent Desktop Environment (ADE) built on a single control plane (`tw-dev`), star-topology headless Runners, lossless monotonic record streams, unified Coordinator/Worker UI, model-native flat worker orchestration, and a thin Tauri 2 shell—retaining Cairn's personal assistant moat (long-term memory, proactivity/restraint, schedules, IM/mail, `cua-driver`, `agent-browser`).
> **2026-12-08 / 2026-12-09 Owner Decisions Update (AUTHORITATIVE OVERRIDES)**:
> - **Section 9** locks Split Durable SSE + HTTP Batch Pump (1A), retires Section 4's static `task_dag` / `task_dag_node` DB engine in favor of model-native flat Harness + coalesced wakes (1B), locks dedicated preview origin + `@xterm/xterm` drawer retiring `ghostty-web` (3A/3B), locks subscription-only auto-failover with paid API-key confirmation gate (4A/4C), and locks `< 150 ms` Web TTI + **Tauri 2** desktop migration (5A/5B).
> - **Section 10 (2026-12-09)** strictly **BANS `@cpajs/cpa` (`CLIProxyAPI`)** across the entire stack (overriding earlier CPA references in §§1–3 & §8 due to vendor account-ban risk), enforces **First-Principles Pruning (delete unneeded features outright; zero single-consumer fake `packages/*`)**, and locks the Owner's 4 Keep/Cut pruning rulings (~23,800+ LOC additional deletion) + 4 `stablyai/orca` high-value UX/workflow enhancements.
> - **Section 11 & Section 12 (2026-12-09)** document the **GUI ⇄ TUI Same-Session Exclusive Handoff** design (`--resume <sessionId>` over shared CLI JSONL) and the **Live `tw-dev` / `rex` / `agy` Handoff Runbook**.

---

## 1. Three-Layer Star Topology and Single-Directory Portability

| Layer | Deployment | Optionality | Responsibilities |
|---|---|---|---|
| **L1 Presentation (`Clients`)** | Browser / PWA / Tauri 2 thin desktop shell / IM / Mail | Web required; Tauri 2 shell optional | Pure rendering and interaction sharing one `apps/web` SPA and one WS + HTTP wire client. Thin remote mode embeds no server; local mode manages sidecar processes cleanly. |
| **L2 Control Plane (`apps/server`)** | `tw-dev` (24/7 central host) | Required (single center) | Coordinator brain (`@earendil-works/pi-durable`; the clean `1.5.0` -> `1.8.0` upgrade lands in Phase 0), optional embedded `@cpajs/cpa` (`CLIProxyAPI` on `127.0.0.1`), memory & proactivity, schedules, `notification-router.ts` over `thread-presence.ts` (`evaluatePresenceRouting`), `worker-question-forward.ts`, Task DAG scheduler, centralized Skills/HTTP MCP/Secrets vault, `/git/` hosted git relay, SQLite metadata (`~/.cairn/server/server.db`), and host-monotonic JSONL streams. |
| **L3 Execution Plane (`apps/daemon` refactored as `cairn-runner`)** | `tw-dev` local + `Mac mini` + `MacBook` | Per host (headless daemon) | Thin headless daemon connecting outbound via WS/HTTP (zero inbound ports). Dual runtime adapters (`@botiverse/oar` + Eta-style standalone ACP fallback), `HostTools` / `mcp-bridge`, `computer/` (`cua-driver` + `agent-browser` with `allowForeground` guard), git worktrees, `self-update.ts`, `runner-launch-agent.ts`, `process-tree.ts`, `memory-hold.ts`, and `task-sleep-prevention.ts`. |

### 1.1 Single-Directory Portability (`~/.cairn/`) and Host Migration

All control-plane persistent state lives strictly inside `~/.cairn/`. Today that is `~/.cairn/server/` (`server.db`, `secretbox.key`, `vapid.json`), `~/.cairn/skills/`, `~/.cairn/server/repos/`, and `~/.cairn/server/attachments/` (`apps/server/src/config.ts`). vNext adds:
- `~/.cairn/server/server.db`: Structured low-frequency state (teams, projects, tasks, `task_dag`, `task_dag_node`, schedules, memory, approvals, Runner registry, stream checkpoints/indexes, token & quota rollups) — the same SQLite file, growing the new tables; no second database.
- `~/.cairn/streams/<sessionId>.jsonl` (new): Append-only host-monotonic record stream keyed by `globalSeq` (zero SQLite write-lock contention for token streaming; supports `afterSeq` / `beforeSeq` paging and lossless offline replay).
- `~/.cairn/deliverables/` (new): Versioned deliverables (HTML/React artifacts, PPTX, PDF, images).
- `~/.cairn/secrets/` (new): Encrypted credentials (`0600` permissions: vault secrets, MCP OAuth tokens, and `@cpajs/cpa` state/auth directory under `~/.cairn/secrets/cpa/auths`).

**Host Migration**: No active-active clustering or split-brain replication. Moving the central server uses offline cutover: stop old `cairn-server` -> `rsync` `~/.cairn/` (or restore via `scripts/ops/backup-server-db.sh`) -> start on new host -> update `serverUrl` and re-authenticate Runners via `machine-enroll` / `machine-credential` (avoiding Runner identity conflict if the old central host also ran a local Runner).

---

## 2. Execution Model, Subscriptions, and Dual-Adapter Runtime Seam

### 2.1 Coordinator (`pi-durable`) vs Worker (OAR + Standalone ACP Fallback)

- **Coordinator Brain (`apps/server/src/coordinator/`, `@earendil-works/pi-durable` `~1.8.0`)**:
  - Zero legacy user `pi.live` migration constraint (owner confirmed zero external users): upgrade cleanly from `1.5.0` to `~1.8.0` in lockstep with `@botiverse/oar` so workspace `@earendil-works/pi-ai` / `pi-durable` versions stay unified.
  - Handles 24/7 personal assistant workflows: chat, long-term memory consolidation/pre-expiry folding, proactivity & restraint, schedules, mail/IM entry points, lightweight direct tools, and Task DAG delegation.
  - **Model Connectivity**: Supports direct API-key/configured providers AND optional embedded **`@cpajs/cpa` (`CLIProxyAPI` v8.1.8)** child process managed on-demand by `cairn-server`:
    - Strictly bound to `127.0.0.1` (`server.host: '127.0.0.1'`, free port picked automatically);
    - Auth files under `~/.cairn/secrets/cpa/auths` (`0700`/`0600`) with OAuth login flow relayed through `cairn-server` settings UI (since `tw-dev` is headless);
    - Exposes OpenAI/Anthropic-compatible local base URL to `pi-durable`, with a **one-click API-key switchback** in settings whenever subscription rate limits or upstream account-risk flags occur.
- **Worker Runtimes (`apps/daemon` via unified `SessionRuntime` seam, directly modeled on `0xfe-project/eta`)**:
  - **Primary Adapter (`@botiverse/oar@0.145.0`)**: Drives official vendor CLIs & native logins (`claude`, `devin`, `pi`, `antigravity`; expandable to OAR's remaining built-in runtimes such as `codex`, `opencode`, `kimi`, `grok`, `qwen`, `qoder`, `factory`, `codebuddy`, `dsh`, `bottega`).
  - **Generic ACP Fallback Adapter (Eta `packages/eta-runtime-acp` pattern)**: Because `@botiverse/oar` intentionally omits a generic `acp` runtime, custom/community ACP agents live in a **separate thin adapter** alongside OAR behind Cairn's `SessionRuntime` interface—not stuffed into OAR's record stream:
    - Reads per-machine `~/.cairn/acp.json` (`{ agents: AcpAgentConfig[] }`, validated atomically so malformed config refuses writes rather than dropping entries);
    - Spawns `@agentclientprotocol/sdk` stdio subprocesses (`AcpAdmin`, `AcpCatalog`, `AcpProcess`, `AcpDelegate`, `AcpTranslator`) in the task worktree `cwd`;
    - Answers `session/request_permission` automatically (`allow_once` / `allow_always`), exposes Cairn's `HostTools` HTTP MCP + plugin MCPs via `session/new`, and folds `session/update` notifications into the same unified host stream events.

### 2.2 Global vs Project Threads and Worker Callback Routing

- One unified Coordinator brain across **multi-scope threads** (`Global` thread synced with IM/Mail + `Project` threads automatically mounting project repo, `project.instructions`, default Runner, and project skills/MCP).
- Every `delegate_work` binds an immutable `parentThreadId`.
- **Strict Message / Question / Approval Separation**:
  1. **Worker -> Coordinator -> User**: Workers never send direct chat/IM prose to the user. Task completion, failure, and rate-limit stops wake `parentThreadId`, and the Coordinator reports to the user via `notify_user` / IM.
  2. **Worker `ask_user` -> Direct to User**: Per the owner decision implemented by `apps/server/src/coordinator/worker-question-forward.ts`, Worker questions forward immediately into the owner's active conversation and Needs You inbox; one-click answer resumes the blocked tool call, and the Coordinator never answers on the user's behalf.
  3. **Sensitive Host Actions -> Approval Gate**: Native CLI coding tools (`Bash`, `Edit`, `Write`) run unattended inside isolated worktrees; **Cairn Host MCP tools with external side effects** (outbound email, external IM send, destructive external MCP calls) pause at server approval middleware (`approvalMiddleware` / `actionProposal`) until the user clicks Allow/Deny.

---

## 3. OAR Integration Contracts, Host MCP Bridge, and Honest Capability Matrix

Verified against `@botiverse/oar@0.145.0` and `0xfe-project/eta`:

### 3.1 Host-Monotonic `globalSeq` Stream (Fixes `resume` `seq=0` Reset & Partial Tail Folding)

1. **Epoch + Global Sequence**: OAR resets `seq` to `0` on every `SessionOptions.resume`. The Runner tags every emitted record with `(runEpoch, oarSeq)`. `cairn-server` deduplicates idempotently on `(sessionId, runEpoch, oarSeq)` and assigns a strictly monotonic **`globalSeq`** before appending to `~/.cairn/streams/<sessionId>.jsonl` and updating `~/.cairn/server/server.db`.
2. **View Checkpoints + Tail Paging**: Because partial raw tails (e.g., last 100 lines) break deterministic state folding (`reduceSessionView` / cumulative token totals / open `tool_call` matching), `cairn-server` persists periodic `ViewCheckpoint` snapshots in SQLite (or stream checkpoint frames) alongside `globalSeq`. Initial UI opens hydrate from the latest checkpoint + tail `globalSeq` delta (`afterSeq`), and scrolling upward fetches older raw chunks via `beforeSeq`.
3. **Secret Redaction**: All OAR `rawEvents()` and ACP outputs pass through Cairn's unified `redact` pipeline before writing to JSONL or broadcasting over WS.

### 3.2 `HostTools` (`serveMcpTools`) + Credential-Free `mcp-bridge`

- **Single Host MCP Surface (`HostTools`)**: Runner hosts Cairn's session tools (`ask_user`, `request_takeover`, `request_secret`, `attach_file`, `call_helper` / `list_helper_options` / `send_helper` / `answer_helper` / `merge_helper` / `stop_helper` / `list_helpers`, artifact/task tools, and sensitive external tools; note: decision 1B removed `task_dag`, so §§4–5 DAG notes remain historical) on `127.0.0.1` via `@botiverse/oar/mcp` `serveMcpTools` (protected by a per-session bearer token) rather than relying on OAR's limited `userQuestions: "host"` (which only `claude` and `codex` support and which declines non-question tool permissions).
- **Fixed Loopback Gateway + `mcp-bridge` for `devin` / `antigravity` (`mcpServerCredentials` Refusal)**:
  - OAR refuses `mcpServers` carrying `headers` or `env` (`refusedSessionOptions.mcpServerCredentials`) on `antigravity` (because `agy CLI` writes MCP configs verbatim into plaintext `conversations/<id>.db`) and `devin`.
  - Following Eta (`eta-runtime-oar/src/delegate.ts` + `eta-runtime-kit/src/mcp-bridge.ts`): when `installedSessionCapabilities(runtime, installation).refusedSessionOptions.mcpServerCredentials` is present, Runner passes a **credential-free `stdio` entry** (`command: cairn-runner, args: ["mcp-bridge", ...]`) and injects URL + bearer/header values via `SessionOptions.env` (`CAIRN_HOST_MCP_URL`, `CAIRN_HOST_MCP_TOKEN`, `*_SECRET`), which OAR automatically redacts from logs/streams.
  - For HTTP MCP connectors reused across `resume`, the Runner exposes a stable local loopback proxy endpoint per Runner (or updates `SessionOptions.mcpServers` cleanly on each `resume` open) so resumed CLI sessions never call dead ephemeral ports (avoiding Eta `#833`).
  - **Antigravity `toolSummary` sanitization**: Host tool invocation wrapper strips undeclared `toolSummary` fields injected by `agy` before schema validation.

### 3.3 Full OAR Capability Matrix & Honest Runtime Fallbacks

All UI controls and Runner options are driven by `installedSessionCapabilities(runtime, installation)` + method checks (`Session.steer`, `Session.withdraw`, `Session.compact`, `Session.stopTask`, `runtime.login`, `runtime.accountUsage`), never hard-coded assumptions:

| Domain | OAR API | Cross-Runtime Reality & Cairn Behavior |
|---|---|---|
| **Sessionless Inventory** | `installation()`, `install()`, `update()`, `checkUpdate()`, `upgrade()`, `orientation()` | Settings page aggregates installed version, upstream version, ownership (`self-managed` / `Nix` / `Homebrew`), and one-click upgrade across all Runners. |
| **Auth & Quotas** | `login()`, `logout()`, `authStatus()`, `accountUsage()`, `inspectLimitResets()` | `claude` & `antigravity` support browser/OAuth `login` + `accountUsage` directly in settings (replacing terminal login popups); `devin` lacks OAR `login` & `accountUsage` (shows `authStatus` + terminal/CLI guidance when unauthenticated and reads rate limits from turn failure text); `pi` uses provider keys (`createPiProviderAuth`); `inspectLimitResets` runs on Linux `claude` only (`unsupported_platform` on macOS/Windows). |
| **Pre-run Capabilities** | `installedSessionCapabilities()`, `listModels()` (with `effort`/`tier`) | Pre-run composer dynamically enables/disables `steer`, `compact`, `stopTask`, `images`, `effort` based on real installation declaration; server rejects unsupported combos with typed `rejected` errors. |
| **Instructions Injection** | `appendSystemPrompt` vs first-prompt `<agent>` fallback | `claude`, `antigravity`, `pi` receive Cairn `project.instructions` + team rules via `appendSystemPrompt` (and `.cairn/BRIEF.md` excluded from git status); `devin` refuses `appendSystemPrompt` -> automatically falls back to prepending `<agent>...</agent>` to the first user prompt (Eta `#introduced` pattern, skipped on resume for `KEEPS_APPEND_ON_RESUME` runtimes). |
| **Session Controls** | `prompt`, `steer`, `queue`, `withdraw`, `abort`, `deliver`, `compact`, `stopTask` | Mid-turn composer uses `steer` where `Session.steer` exists (falling back to `queue` + `withdraw` edit/cancel); `compact` disabled when `manualCompaction.kind === 'unsupported'` (`devin`, `antigravity`); `stopTask` shown only when declared (`claude`). |
| **Subagent Attribution** | `agentPath`, `AttributionTier` | Nested subagent tree & token attribution rendered when `attribution` is `attributed` or `nested` (`claude`, `codex`, etc.; note `claude` child spend is unattributed in totals); `devin` / `antigravity` (`opaque`) and `pi` (`none`) render clean root tool calls without fabricating child trees. |

**One harness registry, four fallback layers (s250)**: Coordinator and Worker open harnesses from the same `createOarHarnessRegistry` / `resolveOarHarnessRuntime` (`packages/oar-runtime/src/harness-registry.ts`), which covers every `OAR_MANAGED_HARNESSES` id (24; `acp` stays a host-supplied client). The only Coordinator difference is Pi: the server passes its own untrusted `pi-rpc-entry.mjs` subprocess. When a harness lacks a capability, Cairn degrades instead of failing:

1. **Refused optional options** — `OPTIONAL_REFUSABLE_OPTIONS` (`appendSystemPrompt`, `endTurnProcessesOnAbort`, `nativeMemoryDefault`, `name`, `sessionLogUpload`, `userQuestions`, `modelRequests`, `effortFallback`, `serviceTierFallback`, `resumeCwdPageTimeoutMs`) are dropped one by one with a `session_option_unsupported` / `append_system_prompt_unsupported` lifecycle record; the Coordinator then sends its refused `appendSystemPrompt` with the first turn.
2. **Unbounded context** — `planContextCompaction(manualCompaction)` picks native `Session.compact` only when declared `supported` and present; otherwise the Coordinator flushes durable facts to MEMORY.md (when a turn reports context at or above 85% of the window, or on `compactThread`), opens a fresh native session, and sends `compactionStateBlock` + a bounded handoff summary with the next turn. A context-overflow failure takes the same route without the flush.
3. **Hot-switch controls** — `planHarnessDegradations` labels model switch, thinking depth, side question, MCP, steer, compaction and system prompt as native or with their fallback; `GET /api/teams/:id/chief/diagnostics` returns it as `coordinator.harness` next to `coordinator.harnesses`.
4. **Unnamed-model workers** — `resolveWorkerRouteCandidates` lists available `team_top_models` in order; dispatch moves past a rate-limited or unavailable #1 to #2 and reports `modelFallback` (the Coordinator mentions it in one clause). A named model or pinned account is kept, and the task waits for the owner's retry or model change.

**OAR Version Discipline**: Exact pinned version (`@botiverse/oar: "0.145.0"`) will be isolated behind a new `apps/daemon/src/runtime/oar/` adapter (Phase 2); upgrades follow SOP: bump version -> run 4-runtime real CLI smoke matrix -> merge -> Runner `self-update.ts` rollout.

---

## 4. Detailed Task DAG & Dependency-Stacked Worktree Architecture

### 4.1 DAG Schema (`task_dag` & `task_dag_node` in `~/.cairn/server/server.db`)

Large multi-step tasks are decomposed by the Coordinator (or a Planner Worker) into a structured **Task DAG** previewed in the UI for user approval before execution starts:
- **DAG Header**: `{ dagId, parentThreadId, rootTodoId, status: 'draft' | 'approved' | 'running' | 'paused' | 'completed' | 'failed' | 'aborted', createdAt }`.
- **Node Fields**:
  - `id`, `title`, `description`, `acceptanceCriteria`
  - `dependsOn: string[]` (acyclic verified by topological sort before approval/mutation)
  - `assigneeRuntime` (`claude` | `devin` | `pi` | `antigravity` | `acp.<id>` | `coordinator_review`)
  - `assigneeModel?`, `effort?`, `targetMachineId?`
  - `repoId?`, `workspaceMode: 'worktree' | 'readonly' | 'none'`
  - `baseBranch?`, `worktreeBranch?` (`cairn/task-<seqNum>`), `headSha?`, `handoffRef?` (`refs/cairn/tasks/<nodeId>`)
  - `status: 'pending' | 'blocked_upstream' | 'queued' | 'running' | 'waiting_input' | 'rate_limited' | 'parked_offline' | 'completed' | 'failed' | 'stale_upstream' | 'aborted'`
  - `sessionId?`, `runEpoch`, `outputSummary?`, `deliverableIds[]`, `retryStreak`, `lastFailureCode?`

### 4.2 Worktree & Dependency Branch-Stacking Rules

Eliminating stale-base collisions while respecting read-only tasks and cross-machine hops:

1. **Non-repo or coordination nodes (`repoId == null` or `workspaceMode === 'none'`)**: Skip all git/worktree steps.
2. **Read-only repo inspection nodes (`workspaceMode === 'readonly'`)**: Open a clean detached worktree at `baseBranch` / target `headSha` without creating a deliverable branch or dirtying the primary checkout.
3. **Root code nodes (`workspaceMode === 'worktree'`, zero same-repo `dependsOn`)**: Runner automatically creates an isolated worktree & branch `cairn/task-<seqNum>` from the project's `baseBranch` (`git fetch origin` first when online).
4. **Single same-repo upstream dependency (`dependsOn` has 1 node `U` in the same `repoId`)**:
   - **Same Runner host**: Stack `cairn/task-<V.seqNum>` directly onto `U.headSha` via `git worktree add`.
   - **Cross-machine (`U` ran on `tw-dev`, `V` targets `Mac mini`)**: When `U` completes with uncommitted or unpushed commits, `U`'s Runner commits/bundles and pushes `refs/cairn/tasks/<U.id>` to `cairn-server`'s built-in `/git/` host (`apps/server/src/routes-git-hosting.ts`)—or configured remote—and `V`'s Runner fetches `refs/cairn/tasks/<U.id>` as the starting commit for `cairn/task-<V.seqNum>`.
5. **Multi-upstream fan-in (`dependsOn` has >= 2 nodes `U1..Uk` in the same `repoId`)**:
   - **Never silently auto-merge** across divergent branches. Runner creates `V`'s worktree from `baseBranch`, fetches every `U_i.handoffRef`, injects `U1..Uk` branch names, commit SHAs, summaries, and diff stats into `V`'s brief, and instructs `V` to merge/integrate them explicitly and resolve conflicts (pausing into `needs_attention` if unresolvable).
6. **Worktree GC & Disk Guard**: Retention sweeps (`diskGuard` + 7-day post-merge/archive TTL) explicitly **pin** any worktree whose `headSha` is still referenced by non-terminal downstream DAG nodes before running `git worktree remove`.

### 4.3 DAG Scheduling, Failure, Invalidation & Closure Edge Cases

- **Cycle / Invalid Ref Guard**: `create_dag` / `edit_dag` runs Kahn topological validation and verifies referenced `repoId` / `targetMachineId` / `assigneeRuntime` before persisting or starting.
- **Upstream Failure Isolation**: If `U` enters `failed` or `aborted`, all direct/transitive dependents move to `blocked_upstream` and never dispatch on partial work.
- **Upstream Retry / Edit Invalidation (`stale_upstream`)**: If the user (or retry policy) re-runs or edits an already-completed upstream node `U` while downstream node `V` is queued/running/completed, `cairn-server` aborts any active run of `V`, marks `V` and its descendants `stale_upstream`, and re-queues them once `U` emits a new `headSha`.
- **Coordinator Closure Rule**: Coordinator cannot mark a code/research Worker DAG node `completed` by hand without a real recorded worker completion receipt (`headSha` or deliverable record) and `acceptanceCriteria` verification.
- **Mid-Run User DAG Edits**: Adding/removing pending nodes or changing `assigneeRuntime`/`targetMachineId` on unstarted nodes takes effect dynamically without aborting unrelated already-running sibling branches.

---

## 5. Unified UI Architecture & Real-App Branch Exploration Workflow

### 5.1 Phase 0.5: Real-App Layout Direction Branches (Before Refactoring `apps/web/src`)

When the layout direction for a main surface is open, build each direction on its own branch in the real app, screenshot each with real rendered pixels (per `apps/web/DESIGN.md` P2 and P7), let the owner pick, and delete the other branches:
- Deliverable: real rendered before/after screenshots of the candidate branches, delivered as an HTML attachment in the task conversation, verified against `apps/web/DESIGN.md` tokens.
- Must cover all core states: empty/onboarding, Coordinator stream + inline DAG approval card, active Worker `StreamView` (`agentPath` nested tree, queue/withdraw, `ask_user` card, `rate_limited` relay card), 6-tab right Inspector (DAG graph, `@pierre/diffs` + `@pierre/trees`, sandboxed preview, `ghostty-web` shell, live device viewport, memory), and narrow/mobile drawer responsiveness.

### 5.2 Unified Three-Column ADE & Single Isomorphic `StreamView`

Delete `<HcTerminalPane>` (`apps/web/src/board/hc-terminal-pane.tsx`), `apps/web/src/resources/hc-machines-panel.tsx`, `apps/web/src/resources/hc-trajectory-panel.tsx`, the `hc` API client `apps/web/src/api/hc.ts`, and their callers (`apps/web/src/board/side-chat.tsx`, `apps/web/src/resources/machines-page.tsx`). Maintain **one isomorphic `StreamView`** driven by unified `StreamItem[]` with `displayMode`:

| Dimension | `displayMode="coordinator"` | `displayMode="worker"` |
|---|---|---|
| **Data Model** | `StreamItem[]` (mapped from `pi-durable` `1.8.0` entries) | `StreamItem[]` (projected deterministically from host-monotonic stream + checkpoints) |
| **`tool_call` / `thinking`** | Collapsed by default to single-line summaries (click to inspect full input/output) | Expanded full engineering trace (commands, file diffs, `agentPath` nested subagent trees) |
| **Task / DAG Cards** | Inline editable Task DAG preview/approval cards & live Worker summary cards (click opens Worker `StreamView` in place) | Top bar showing Runner host, runtime, model, stacked worktree branch, `globalSeq`, token/time counters, and DAG upstream/downstream links |
| **Bottom Composer** | Chat input + attachments + skills/commands | Capability-gated `deliver` (`steer` or auto-downgrade `queue`), pending queue list with `withdraw`/edit, `compact`, `abort`, `stopTask`, and `resume` continuation on idle/disposed sessions |

### 5.3 Right Inspector (6 Tabs, Evolving `side-panel-panes.ts`)

1. **Tasks & DAG**: Interactive DAG dependency graph, per-node status, stacked branches, retry/invalidate actions.
2. **Diff & Files (`@pierre/diffs` + `@pierre/trees`)**: Worktree aggregate diff + file tree, Unified/Split toggle, inline edit mode, virtualized for 50+ changed files.
3. **Deliverables Preview**: Extends existing `apps/web/src/board/design/design-frame.tsx` & `srcdoc.ts` (`sandbox="allow-scripts allow-forms allow-downloads"` + strict `withPreviewCsp` blocking parent DOM/Cookie/Storage access) for HTML artifacts, plus an **in-browser isolated JSX/TSX compilation worker** (using local bundled compiler/runtime assets served under strict same-bundle CSP rather than unpinned external CDN scripts) for interactive React component deliverables, with version diffing and element comments (`made-files.tsx` / `artifact-panel.tsx`).
4. **Manual Shell (`ghostty-web`)**: Pure human-operated auxiliary terminal per Runner (`tw-dev`, `Mac mini`, `MacBook`), **zero coupling to agent state machines**; gated on Phase 0 CJK IME, `Ctrl+C`, and `Cmd+K` verification (retaining `@xterm/xterm` as immediate fallback only if `ghostty-web` `0.4.0` fails IME).
5. **Live Viewport**: `cua-driver` (`bounded` / `standard` permission switch) + `agent-browser` on-demand streaming per Runner (`computer-screen.tsx`, `browser-pane.tsx`).
6. **Memory**: Existing `apps/web/src/chief/memory-panel.tsx` (rendered by `board/home-c.tsx`, `chief/memory-dialog.tsx`, `pages/project-settings-page.tsx`) wired to Coordinator/Project memory entries.

### 5.4 Web Performance Architecture (Real Delta Over `main`)

`main` already ships `GET /api/bootstrap` (`apps/server/src/routes-bootstrap.ts`), 24h TanStack Query persistence (`apps/web/src/api/query-persist.ts`), lazy chunk imports (`excalidraw`, `pdfjs-dist`, `docx-preview`, `shiki`, `novnc`), and HTML sandbox CSP. vNext targets the remaining bottlenecks:
1. **Strict Lazy Splitting for New Heavy Packages**: Force `React.lazy` on `@pierre/diffs`, `@pierre/trees`, `ghostty-web` WASM, and TSX preview worker; keep core entry bundle gzip **< 150 KB**.
2. **Upgrade Local Snapshot Cache to IndexedDB**: Migrate `query-persist.ts` from synchronous `localStorage` to asynchronous IndexedDB storing sidebar projects, active task metadata, and the latest `ViewCheckpoint` + 50 tail items per recent thread for **0ms local first paint** while single WS `subscribe(sessionId, afterSeq)` syncs deltas in the background.
3. **Checkpoint + Backward `beforeSeq` Windowing**: Server sends latest `ViewCheckpoint` + latest 100 `globalSeq` records on open, with virtualized (`@tanstack/react-virtual`) upward lazy loading via `beforeSeq` for 10k+ line tool outputs at 60/120 FPS.
4. **Performance Gate (Gate 7)**: Cached/Tauri hot & cold TTI **< 150 ms** (local/warm cache ready state); project/worker/inspector tab switch **< 30 ms** with zero full-screen loading spinners.

---

## 6. System Engineering Guarantees and Tauri 2 Thin Shell

### 6.1 Runner Reliability, Process Lifecycle, and Security

- **3-Stage Worker Lifecycle**: *Active* -> *Warm Idle* (5–10 min keepalive for zero cold-start follow-up) -> *Dispose & Resume* (on timeout, `MemoryHold` pressure, or `self-update.ts` drain: `session.dispose()` + `process-tree.ts` descendant kill while persisting `nativeSessionId` + `runEpoch`).
- **Retained Proven Daemon Modules**: Preserve `machine-client.ts`, `machine-credential.ts`, `machine-enroll.ts`, `self-update.ts`, `runner-launch-agent.ts`, `process-tree.ts`, `task-sleep-prevention.ts`, `backend/memory-hold.ts`, `git.ts` / `local-merge.ts` / `github-probe.ts` / `github-push-probe.ts` / `host-permissions.ts`, and `computer/` (`cua-driver`, `agent-browser`, `host-screen.ts` `allowForeground` guard).
- **Reconnect & Dedupe**: Runner `unackedBuffer` replays from `lastAckedGlobalSeq`; server deduplicates `(sessionId, runEpoch, oarSeq)` idempotently.
- **Offline / Rate-Limit / Concurrent Input**:
  - Multi-client concurrent sends deduplicate by `clientMessageId` and serialize strictly in server queue order.
  - Offline target Runner (`MacBook` lid closed) parks tasks in `parked_offline` with configurable TTL and auto-resumes on reconnect.
  - Rate-limited OAR sessions read `accountUsage()` reset timestamp where available (or turn error text on `devin`) -> enter `rate_limited` with countdown + one-click Wait-for-Reset or Switch-Profile/Runtime relay.
- **Node 24 Baseline**: Align `package.json` `engines.node` to `>=24.0.0` across workspace packages (`.nvmrc` and CI workflows already run Node 24) and verify `better-sqlite3` / `sharp` native builds across `tw-dev` (Linux), `Mac mini` (macOS), and `MacBook` (macOS).

### 6.2 Tauri 2 Desktop Shell (`Phase 5`, Replacing Legacy Electron Shell)

- **Dual Mode**:
  1. **Remote Thin Client (Default)**: Connects to `tw-dev` `cairn-server` over HTTPS/WS/Tailscale; embeds zero server/Node/SQLite processes; macOS idle RAM target **< 120 MB** (active WebView + tray + native notifications + global shortcuts + `tauri-plugin-updater`).
  2. **Local Embedded Mode**: Spawns bundled Node 24 server/runner sidecars + `@cpajs/cpa` Go binary when running standalone without `tw-dev`.
- **Mandatory Risk Gates Before Retiring Electron**:
  - Verify Linux Wayland WebKitGTK stability (explicitly handling `WEBKIT_DISABLE_DMABUF_RENDERER` if needed and measuring real PSS);
  - Verify `apps/web` Chromium CSS features (`field-sizing`, `@container`, `color-mix`, `popover`, Tailwind v4 `oklch`) render cleanly on WKWebView and WebKitGTK;
  - Verify `better-sqlite3` (or `node:sqlite` migration) inside standalone local-mode sidecar before retiring the Electron shell.

---

## 7. Codebase Audit: Accurate Retirement & Reuse Map

1. **Legacy State Tables & Memory Bindings to Retire (Verified Against `apps/server/src/db/schema/`)**:
   - Retire obsolete worker-step state tables: `step`, `steer_pending` (`steerPending`), `queued_message` (`queuedMessage`), `stop_pending` (`stopPending`), `step_quota`, `step_subscription`, `step_schedule`, `step_blocker_handoff` (note: `workerQuestion` is **not** a separate table—it lives as `ASK_USER_QUESTION_KIND` JSON inside `message` / `chiefMessage` and moves cleanly onto unified stream events + `worker-question-forward.ts`), plus `hc-*` in-memory `taskBindings` and `build-stalled-sweep.ts`.
   - Migrate `todo` / `build` / `message` projection onto `session`, `task_dag`, `task_dag_node`, `stream_checkpoint`, and JSONL streams.
   - Re-wire the 3 real `hc` dispatch entry points (`claimScheduleWake`, split-task dispatch, `listSecretsWithEnvValues`) plus `apps/daemon/src/step-*` and `apps/daemon/src/shadow-repo.ts` removal.
2. **Existing Mature Modules to Reuse Directly**:
   - **Notification Presence Routing**: `apps/server/src/services/thread-presence.ts` (`evaluatePresenceRouting`, called from `notification-router.ts`) — wire OAR `waiting_approval` / `needs_attention` / `rate_limited` / `done` / `failed` directly into existing desktop-active -> away-IM/WebPush routing.
   - **Worker Question Forwarding**: `apps/server/src/services/worker-question-forward.ts` — keep Decision 3 direct owner forwarding triggered by `HostTools` `ask_user`.
   - **Project Instructions Parity**: `apps/server/src/services/project-instructions.ts` (`projectTurnContextTraced`) — feed `project.instructions` and project-scoped team context to both Coordinator and Worker (`appendSystemPrompt` / `<agent>` fallback / `.cairn/BRIEF.md`).
   - **Right Panel & Artifact Foundation**: `apps/web/src/board/side-panel-panes.ts`, `browser-pane.tsx`, `computer-screen.tsx`, `made-files.tsx`, `tasks-panel.tsx`, `apps/web/src/chief/memory-panel.tsx`, `design/design-frame.tsx`, `design/srcdoc.ts`.

---

## 8. Phased Execution Plan & Quantified Acceptance Gates

### Phase Breakdown

- **Phase 0 — Runtime Alignment & Empirical Probes (Blocks Execution)**:
  - `T0.1`: Align `engines.node` to `>=24.0.0`, upgrade `@earendil-works/pi-durable` to `~1.8.0`, install `@botiverse/oar@0.145.0` & `@cpajs/cpa@0.1.0`, verify native addons on `tw-dev`, `Mac mini`, `MacBook`.
  - `T0.2`: Run automated 4-runtime probe (`claude`, `devin`, `pi`, `antigravity`) covering `installation`, `listModels`, `installedSessionCapabilities`, `login`/`authStatus`/`accountUsage`, `mcp-bridge` + `*_SECRET` env + `toolSummary` stripping, `appendSystemPrompt` fallback, `abort`, and `dispose -> resume` `seq=0` reset.
  - `T0.3`: Spike `ghostty-web@0.4.0` CJK IME / `Ctrl+C` / `Cmd+K` and `@pierre/diffs` + `@pierre/trees` 50-file render performance + in-browser TSX sandbox compilation to de-risk Phase 4.
- **Phase 0.5 — Real-App Layout Direction Branches (When Direction Is Open)**:
  - `T0.5`: When layout direction is open, build each direction on its own branch in the real app, deliver real rendered before/after screenshots as an HTML attachment in the task conversation, let the owner pick, and delete the other branches before finalizing `apps/web/src`.
- **Phase 1 — Shared Contracts, Stream Store & `@cpajs/cpa` Control Plane**:
  - `T1.1`: Define `RecordStream`, `(runEpoch, oarSeq, globalSeq)`, `StreamViewCheckpoint`, capability matrices, `TaskDag` schemas, and WS/HTTP wire RPCs in `packages/shared`.
  - `T1.2`: Implement `~/.cairn/streams/<sessionId>.jsonl` append/redaction/dedupe/`globalSeq` mapper, `afterSeq` + `beforeSeq` windowing, and the `session`, `task_dag`, `task_dag_node`, `stream_checkpoint` tables in the existing `~/.cairn/server/server.db` in `apps/server`.
  - `T1.3`: Upgrade Coordinator to `@earendil-works/pi-durable` `~1.8.0` and integrate on-demand `@cpajs/cpa` (`127.0.0.1`) subscription gateway with `0600` credential persistence, remote OAuth UI relay, and one-click API-key fallback.
- **Phase 2 — Headless OAR + Thin ACP Runner (`apps/daemon`)**:
  - `T2.1`: Refactor `apps/daemon` retaining `machine-client.ts`, `machine-credential.ts`, `machine-enroll.ts`, `self-update.ts`, `runner-launch-agent.ts`, `process-tree.ts`, `task-sleep-prevention.ts`, `memory-hold.ts`, `git.ts` / `local-merge.ts` / `github-*`, and `computer/`.
  - `T2.2`: Build `@botiverse/oar` adapter (`apps/daemon/src/runtime/oar/`), `HostTools` (`serveMcpTools`) + `mcp-bridge` stdio subcommand, `toolSummary` stripping, 3-stage `active`/`warm_idle`/`dispose->resume` lifecycle, and `unackedBuffer` replay.
  - `T2.3`: Build Eta-style standalone ACP fallback (`~/.cairn/acp.json`, `@agentclientprotocol/sdk`, auto-allow `session/request_permission`) + OAR sessionless ops (`installation`, `login`, `accountUsage`, `upgrade`).
- **Phase 3 — Control-Plane Cutover, Task DAG & `hc-*` / `step-*` Retirement**:
  - `T3.1`: Wire `ask_user` (`worker-question-forward.ts`), sensitive MCP approval middleware, `notification-router.ts`, `claimScheduleWake`, and `project-instructions.ts` onto OAR sessions.
  - `T3.2`: Implement full Task DAG orchestrator (topological cycle validation, approval card, same-repo dependency branch stacking, cross-machine `/git/` ref handoff, `stale_upstream` invalidation, multi-upstream fan-in brief injection, GC pinning).
  - `T3.3`: Delete `hc-*` orchestration (`apps/server/src/services/hc-*` except the terminal/desktop/browser transport, `apps/daemon/src/step-*`, `apps/daemon/src/shadow-repo.ts`, `build-stalled-sweep.ts`) and retire the `step` / `steer_pending` / `queued_message` / `stop_pending` tables plus zero-use regression guards. Keep `apps/server/src/routes-hc.ts` and its `hc-terminal-socket` / `hc-desktop-host` / `hc-browser-host` transport until `T4.2` ships the replacement endpoint for the manual shell and live viewport.
- **Phase 4 — Unified `StreamView`, 6-Tab Inspector & Web Performance**:
  - `T4.1`: Delete `<HcTerminalPane>` and `hc-*` web panels; build unified `StreamView` (`coordinator` / `worker` modes, capability-gated controls, `agentPath` trees, DAG approval cards, `rate_limited` relay).
  - `T4.2`: Upgrade 6-tab Inspector (`Tasks & DAG`, `@pierre/diffs` + `@pierre/trees`, HTML/TSX isolated sandbox preview, `ghostty-web` manual shell, `cua-driver`/`agent-browser` live viewport, memory).
  - `T4.3`: Implement IndexedDB query/checkpoint hydration + strict lazy chunking + `@tanstack/react-virtual` backward paging and pass full 8-hour live-in E2E.
- **Phase 5 — Tauri 2 Desktop Shell & Electron Retirement**:
  - `T5.1`: Build Tauri 2 shell (`connect remote` + `local embedded` dual mode, tray, native notifications, global shortcut, auto-updater).
  - `T5.2`: Pass macOS idle memory check, Linux Wayland WebKitGTK check, WKWebView CSS check, and 8-hour live-in verification; retire the legacy Electron desktop shell.

### Quantified Acceptance Gates (Gates 1–7)

| Gate | Phase | Measurable Pass Bar |
|---|---|---|
| **Gate 1: OAR 4-Runtime & ACP Matrix** | 0, 2 | Real CLI probes pass `open -> prompt -> stream -> HostTools/mcp-bridge -> abort -> dispose -> resume` on `claude`, `devin`, `pi` (`subprocess`), `antigravity`, plus 1 custom `~/.cairn/acp.json` agent; unsupported ops return typed `rejected` and disable cleanly in UI. |
| **Gate 2: Zero Split-Brain, Zero Lost Frames, Zero Orphans** | 1, 2, 3 | Kill & restart `cairn-server` mid-run -> 0 active tasks misclassified `failed`; reconnect after network/lid-sleep + multiple `dispose -> resume` epochs -> 0 lost or duplicated frames across `(runEpoch, oarSeq) -> globalSeq`; `ps` after `dispose` -> 0 orphan child processes. |
| **Gate 3: Question, Approval, Rate-Limit & Task DAG Edge Cases** | 3 | `ask_user` pauses via Host MCP -> forwards directly to owner -> resumes on click; sensitive external MCP tool blocks until approved; rate-limited task enters `rate_limited` with reset time or switch relay; 4-node diamond/stacked DAG across `tw-dev` + `Mac mini` transfers `/git/` refs cleanly, `stale_upstream` aborts downstream on upstream retry, cycles are rejected before dispatch. |
| **Gate 4: Zero Blank Screens & Strict HTML/React Sandbox** | 4 | Any historical or resumed session opens deterministically from checkpoint + JSONL (0 blank screens); Playwright E2E verifies HTML & compiled TSX previews run inside `sandbox="allow-scripts allow-forms allow-downloads"` + strict CSP blocking parent DOM, Cookie, and Storage access. |
| **Gate 5: Manual Shell & Large Diff UX** | 4 | `ghostty-web` (or gated fallback) passes CJK IME input, `Ctrl+C`, `Cmd+K`, and test-runner execution; `@pierre/diffs` + `@pierre/trees` scrolls 50+ changed files smoothly with Unified/Split toggle and inline edits. |
| **Gate 6: 8-Hour Live-In & Tauri 2 Resource Bar** | 4, 5 | Tauri 2 remote-client mode idle RAM **< 120 MB** on macOS; Linux Wayland WebKitGTK renders cleanly without crash; full 8-hour workday dogfooding completes IM -> desktop -> flat worker orchestration across multiple harnesses -> diff review -> sandbox preview -> manual shell -> zero external terminal switch-outs. |
| **Gate 7: Web Instant-Load Red Lines** | 4 | Core entry JS gzip **< 150 KB**; cached/Tauri warm TTI **< 150 ms**; project switch / worker open / inspector tab switch **< 30 ms** with zero full-screen loading spinners; 10k-line tool logs scroll at 60/120 FPS. |

---

## 9. Owner Architecture Decisions & Post-Landing Checklist (2026-12-08)

### 9.1 Locked Architecture Decisions

- **Decision 1A — Split Durable SSE + HTTP Batch Pump vs. Warm-Idle Interactive Byte Socket (Locked 2026-12-08)**:
  - **Prior-art audit (`stablyai/orca` & `0xfe-project/eta`)**: Multiplexing all agent RPCs and subscriptions onto a single stateful control WebSocket (`RemoteRuntimeSharedControlConnection` in `stablyai/orca`) caused single-RPC timeout cascade teardowns across all active sessions (`orca#8541`), reconnect replay storms (`orca#31449`, `orca#27178`), proxy incompatibility (`ws` bypassing `HTTP_PROXY`/PAC, `orca#49913`), and zero-byte heartbeat `EFAULT` disconnects (`orca#23398`), while dropping dedicated terminal sockets immediately on tab close imposed repeated WS/handshake latency (`orca#19871`). Conversely, `0xfe-project/eta` (`eta#1`) pairs durable event storage with cursor-based SSE (`afterSeq` + 15s comment heartbeats) for zero missed-read windows.
  - **Cairn ruling**:
    1. **Agent Sessions & Control Plane**: Keep the shipped **Outbound SSE wake stream (`GET /api/machine/stream`) + HTTP `POST` idempotent batch pump (`OarStreamRecordPump` -> `(runEpoch, oarSeq) -> globalSeq` JSONL)**. Do **not** rewrite session control/transcripts onto a single stateful WebSocket.
    2. **Interactive Byte Streams (`ghostty-web` Manual Shell & Live Viewport)**: Isolate high-frequency interactive PTY and `cua-driver` / `agent-browser` streams onto a dedicated on-demand WebSocket / WebRTC DataChannel outside the control channel, backed by a **2–5 minute warm-idle keepalive window** so switching Inspector tabs does not pay repeated handshake latency.

- **Decision 1B — Retire Static Database Task DAG; Keep Orchestration in the Model & Flat Harness (Locked 2026-12-08)**:
  - **Rationale & prior-art audit**: Static database DAG engines (`task_dag`, `task_dag_node`, cross-machine WIP Git bundles, automatic multi-branch fan-in, `stale_upstream` cascades in Section 4) re-introduce rigid state-machine wrapping over reasoning models. `stablyai/orca` Orchestration v3 (`orca#14840`, `orca#57749`) likewise avoids database DAG tables in favor of flat worker primitives, and its primary production failure mode was waking the Coordinator for a full-context LLM turn on every individual worker status/completion message (`orca#52894`).
  - **Cairn ruling**:
    1. **Drop `task_dag` & `task_dag_node`**: Do **not** implement Section 4's static DAG tables, cross-machine uncommitted Git bundle transfers, or automatic fan-in merges. Leave task decomposition, ordering, and verification to the model itself via Cairn's flat Harness primitives (`dispatch_task`, `steer_task`, `stop_task`, `inspect_task`) over isolated Git worktrees.
    2. **Coalesced Worker Wakes & Non-Actionable Status Folding**: Never wake the Coordinator on transient worker retries or non-terminal progress updates. When multiple parallel workers complete within a short coalescing window (or while a Coordinator turn is already active/queued), fold their completion/failure receipts into a **single** Coordinator wake turn to preserve context and quota.

- **Decision 3 — Isolated Preview Origin + On-Demand `@xterm/xterm` Escape-Hatch Shell (Locked 2026-12-08)**:
  - **Prior-art audit (`Hyper-Int/OrcaBot`, `0xfe-project/eta`, `stablyai/orca`, `coder/ghostty-web`)**: `OrcaBot` isolates every dashboard inside a full VM with Chromium, which is too heavy for self-hosted multi-worktree concurrency, whereas `0xfe-project/eta` (`eta#549`, `eta#1240`, `eta#1241`) ships lightweight sandboxed visual artifacts relayed through the host control plane. For web terminals, `coder/ghostty-web@0.4.0` suffers from shared-WASM-heap memory corruption on CJK grapheme disposal (`ghostty-web#141`), unmerged IME cursor tracking (`ghostty-web#122` / `PR #169`), and macOS key-encoding gaps (`ghostty-web#109`, `#145`), leading `stablyai/orca` (`orca#509`, `orca#26913`) to reject `ghostty-web` and keep `xterm.js` as the web terminal of record.
  - **Cairn ruling**:
    1. **3A (Separate Preview Origin + Static & Dev-Port Relay)**: Render all static HTML/React artifacts and proxied remote worktree dev-server ports inside a dedicated preview origin (separate subdomain or port + strict CSP + short-lived revocable preview token, never same-origin with the Cairn control UI).
    2. **3B (Retire `ghostty-web` -> On-Demand `@xterm/xterm` Drawer)**: Remove `ghostty-web` from the web stack and use `@xterm/xterm` inside a collapsed-by-default Inspector drawer as an on-demand escape hatch (CLI OAuth login, stuck-env recovery, live logs), gated by strict WebSocket `Origin` validation and single-use short-lived PTY tokens.

- **Decision 4 — Subscription-Only Auto-Failover & Paid API-Key Confirmation Gate (Locked 2026-12-08)**:
  - **Prior-art audit (`Hyper-Int/OrcaBot` & `0xfe-project/eta`)**: `OrcaBot` keeps raw credentials out of agent processes via a sidecar secrets broker, while `0xfe-project/eta` pairs multiple CLI subscriptions with BYOK keys.
  - **Cairn ruling**:
    1. **4A (Failover Boundary)**: Automatically fail over across flat-rate monthly subscriptions on rate-limit (`429`/quota cooldown), but **pause and prompt the owner for confirmation** before falling back to metered pay-per-token API keys.
    2. **4B (No Separate Quota Dashboard)**: Skip building a dedicated multi-runtime quota dashboard page; keep UI scope lean.
- **Decision 5A — Instant-Load App Shell (`< 150 ms`) & Virtualized 10k-Line Streams (Locked 2026-12-08)**:
  - **Prior-art audit (`Hyper-Int/OrcaBot` & `0xfe-project/eta`)**: `OrcaBot` lazy-mounts heavy canvas blocks (terminals/browsers) on demand, while `0xfe-project/eta` moved global search to an on-demand `⌘K` palette (`eta#1262`) and caps console/output stream payloads to avoid UI/host memory stalls (`eta#829`).
  - **Cairn ruling**: Strip `index.html` `modulepreload` bloat so only the core chat/stream shell loads initially (`< 150 ms` warm TTI), lazy-load Inspector tabs (Preview, Diffs, `@xterm/xterm` shell) strictly on tab selection, hydrate recent threads from IndexedDB cache, and virtualize long tool/log outputs for 60/120 FPS scrolling.

- **Decision 5B — Migrate Desktop Shell to Tauri 2 & Retire Hand-Rolled Electron Maintenance Bloat (Locked 2026-12-09)**:
  - **Prior-art audit (`Hyper-Int/OrcaBot`, `0xfe-project/eta`, `longbridge/nsh`)**: `0xfe-project/eta`'s `Native Shell` (`longbridge/nsh` v0.8.0) is a custom non-WebView native UI engine that cannot wrap `apps/web` directly and hit Windows startup regressions (`eta#798`), while a Swift-only shell drops Windows/Linux support. `Hyper-Int/OrcaBot` (`desktop/app/src-tauri`) proves a Tauri 2 shell directly wraps the web frontend across macOS/Windows/Linux with low idle RAM and standard Tauri plugins.
  - **Cairn ruling**: Choose **Tauri 2** wrapping `apps/web` directly (remote thin-client default + optional sidecar), replacing the ~1,800 lines of hand-rolled Electron `update-*.ts` machinery and custom host-wrapper glue with official `tauri-plugin-updater` and standard Tauri plugins.

### 9.2 Living Architecture & Implementation Checklist

- [x] **Topic 1A — Runner & Stream Transport Architecture**: Lock Outbound SSE + HTTP idempotent batch pump for agent sessions, plus warm-idle (`2–5 min`) isolated socket for interactive terminal/viewport streams.
- [x] **Topic 1B — Flat Model-Native Orchestration (No Static Task DAG)**: Retire Section 4 `task_dag` / `task_dag_node` design; commit to flat `dispatch_task` Harness + coalesced parallel worker wakes.
- [x] **Topic 2 (`T3.1` / `T3.2`) — Control-Plane Last Mile & Coalesced Wakes (Locked & Dispatched to AGY 2026-12-08)**:
  - **2A (Coalesced Wakes + 5 Edge-Case Guards)**: Fold unclaimed `coordinator_input` worker terminal wakes (`settle`/`failed` with compatible IM origin, excluding 1-to-1 `schedule`/`ownership-handoff` rows) using `WHERE state = 'pending' AND conversationId IS NULL` CAS fallback; deduplicate `wakeDirectNote`; elevate mixed batches with `failed` tasks first under a shared `24,000`-char cap; apply a `1500ms` sibling-active coalesce window that flushes in `0ms` when the last `chief.watches` sibling settles.
  - **2B (`routes-oar-streams.ts:562` Notification Fix & Restraint)**: Replace hardcoded `"OAR worker session"` literal with `oarLifecycleTargetOf`; directly notify only human-blocking outcomes (`waiting_question`, `waiting_approval`, `needs_attention`, `rate_limited`), suppressing direct Worker `completed`/`failed` notifications when watched by a Coordinator thread.
  - **2C (`scheduler.ts` OAR Completion)**: Restore `targetIsBusy` via live `session` lookup, fix `cwd: '/tmp'` fallback & forward `machineId`, and settle `schedule.lastRunStatus` (`succeeded`/`failed`) on OAR worker completion.
- [x] **Topic 3 (`T4.2`) — Deliverables Preview Sandbox v2 & Escape-Hatch Web Shell (Locked 2026-12-08)**:
  - **3A**: Serve static HTML/React artifacts and proxied worktree dev-server listeners from a dedicated preview origin (separate subdomain/port + strict CSP + short-lived preview token).
  - **3B**: Replace `ghostty-web` with an on-demand `@xterm/xterm` side-drawer terminal protected by WebSocket `Origin` checks and short-lived PTY tokens.
- [x] **Topic 4A — Multi-Subscription Failover Boundary (Locked 2026-12-08)**:
  - Auto-switch across flat-rate subscription accounts on rate-limit; require explicit owner confirmation before falling back to metered API keys (skip `4B` standalone quota dashboard).
- [x] **Topic 4C — OAR Worker Env Sanitization & Audited `get_secret` Re-Wiring (Locked 2026-12-08)**:
  - Re-wire `openSecretValues` + host-env sanitization into OAR worker dispatch (`kind: 'env'` injected cleanly; `kind: 'secret'` retrieved on-demand via audited `get_secret` HostTool; skip local HTTP proxy broker).
- [x] **Topic 5A (`T4.3`) — Gate 7 Web Instant-Load & Log Scroll Optimization (Locked 2026-12-08)**:
  - Cut `index.html` `modulepreload` bloat to bring warm app shell DCL `< 150 ms`, lazy-load Inspector tabs on click, hydrate recent views from IndexedDB, and virtualize 10k-line log scroll to 60/120 FPS.
- [x] **Topic 5B (`T5.1` / `T5.2`) — Tauri 2 Desktop Shell & Hand-Rolled Bloat Retirement (Locked 2026-12-09)**:
  - Migrate desktop shell to **Tauri 2** wrapping `apps/web` directly across macOS/Windows/Linux; replace hand-rolled Electron updater/tray/window glue with official Tauri 2 plugins (`tauri-plugin-updater`, notification, global-shortcut, shell) and hit `< 120 MB` idle RAM in remote thin-client mode.
  - **Tauri 2 Cross-Origin & Sidecar Guards**: Drop cross-origin cookies on desktop WebViews (`WKWebView` ITP / `WebView2`) in favor of OS-keychain `Authorization: Bearer <token>` (CORS allowlist `tauri://localhost` and `http://tauri.localhost`); pass `--managed-by-desktop` to disable `daemon/src/self-update*.ts` when bundled as a Tauri Sidecar so `.app` code signatures are never invalidated.
- [x] **Topic 6A — Strict No-CPA Red Line & Isolated Runtime-Home Multi-Subscription Auth (Locked 2026-12-09)**:
  - Permanently ban `@cpajs/cpa` (`CLIProxyAPI`); route all multi-subscription Harnesses through official native CLI binaries with isolated config directories (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, isolated XDG/`HOME`) via `SessionOptions.env` + mutex single-flight OAuth refresh.
- [x] **Topic 6B — External Channels & Streaming Boundary Pruning (Locked 2026-12-09)**:
  - **Keep WeChat** (`apps/server/src/services/im/wechat.ts`, 738 LOC official Tencent iLink `https://ilinkai.weixin.qq.com/` long-polling).
  - **Keep Slack, Replace Implementation**: Replace 898-LOC hand-rolled `im/slack.ts` with official `@slack/bolt` Socket Mode.
  - **Delete Built-in Resident Mail Daemon**: Delete `mail-connector.ts`, `mail-imap.ts`, `mail.ts`, `mail-accounts.ts`, `mail-smtp.ts` (1,339 LOC total); email lookup/sending moves strictly to on-demand external MCP connectors.
  - **Streaming Rule**: Enable real-time token streaming (`publishTextDelta` -> `liveTextStore`) in Cairn Web/Desktop UI (including Coordinator main chat); **strictly forbid body-text token streaming in external IMs (WeChat/Slack)**—emit lightweight acknowledgment/reaction + single final completion message (or interactive question/approval card).
- [x] **Topic 6C — Delete Silent Background Skill Auto-Rewriting & Dual Memory Consolidation (Locked 2026-12-09)**:
  - Delete `skill-learning.ts` (1,096 LOC silent background `SKILL.md` auto-rewriter) and dual background memory consolidation (`memory-consolidation.ts` + `memory.ts`, 3,282 LOC).
  - Standardize on `.agents/skills` (with `~/.claude/skills` compatibility & SHA-256 tamper protection so user-edited skills are left untouched), foreground user-invoked `skill-creator`, and pure Markdown memory files indexed by SQLite FTS5.
- [x] **Topic 6D — Delete 9,496-LOC Full-Desktop VNC/WebRTC Remote-Control Stack (Locked 2026-12-09)**:
  - Delete all full-desktop VNC/WebRTC capture/signaling/viewer modules across `apps/daemon` and `apps/server` (`computer/*`, `machine-computer*.ts`, `webrtc-host.ts`, `webrtc-signal.ts`, `computer-call-store.ts`, `computer-screen.ts`, etc., ~9,496 LOC) and remove `@novnc/novnc`, `rfb2`, and `werift` dependencies.
  - Retain only lightweight CDP browser automation (`Playwright` / `agent-browser` + persistent browser profiles) paired with Decision 3A's isolated preview origin.
- [x] **Topic 6E — Delete Self-Hosted Bare-Git CGI & Peripheral Bloat + Adopt 4 Orca High-Value Gems (Locked 2026-12-09)**:
  - **Delete `/git/*` Bare-Git Server & `personal-space` Bare Repo**: Delete `routes-git-hosting.ts` and `/git/*.git` HTTP CGI plumbing; non-code tasks use plain local directories (zero Git requirement), and multi-machine code tasks sync via standard Git remotes (`origin`) + target-host local `git worktree add`.
  - **Delete Peripheral Bloat**: Delete private design doodle system (`design.ts`, `design-comments.ts`, `routes-design.ts`, `vendor-open-design`, ~1,500 LOC), black-box failure lessons (`retry-lessons.ts`, `reliability-report.ts`, ~900 LOC), and hand-rolled Tailscale wrappers (`tailscale-serve.ts`, `tailnet-peers.ts`, ~750 LOC).
  - **Implement 4 High-Value `stablyai/orca` Workflows**: (1) `.worktreeinclude` automatic copying of untracked `.env`/local config files into new worktrees (+ optional `sharedDirectories` / `wait-for-setup` hook); (2) Diff line-level review annotations (`Annotate AI Diff` -> batch line comments -> one-click `Send to agent` rework); (3) Zero-token scheduled routine `--precheck` shell gate (+ 3-strike auto-pause circuit breaker); (4) Global `Cmd+K` / `Cmd+Shift+K` jump-to-next-attention session + chunked clipboard screenshot paste directly into remote worktrees.
- [x] **Wave 1 Landing (4 Core Branches Landed on `main`)**:
  - **Landed on `main`**: `w1-backup-sqlite-tar` (`7a90250da`), `w1-ui-stream-xterm` (`f7a16d435`), `w1-server-trace-croner` (`92e491f42`), `w1-scripts-knip-gate` (`3532e3ec2`).
- [x] **Wave 1B Mature-Library Swaps & Wave 2 Pruning Landed on `main` (`1d1bf4869` / `bd1e8c2dd`)**:
  - Landed mature-library swaps (`pi-ai`, `shell-env`, `simple-git`, `RuntimeHomeMaterializer`, MCP SDK zero-cred bridge, `octokit`) and Wave 2 pruning/Orca gems (`9,496`-LOC VNC deletion, mail daemon deletion, `skill-learning`/dual-memory consolidation deletion, `/git/*` & `design*` deletion, plus `0320` dangling `tool_result` FK drop & reserved worker secret prefix guard).
- [x] **P0 — Interactive UI/UX Workbench Structural Restructuring & Concise Zero-Lag Coordinator Simulation (`.claude/worktrees/feat-ui-ux-sim`, branch `feat/ui-ux-sim`, 2026-12-09)**:
  - Built directly on the real `apps/web` `/app` UI (`?sim=1` / `/sim`): `240ms` fixed-width zero-rewrap `SidePanel` docked slide-in + `1280px` sidebar rail auto-retreat + `50ms / scale(0.98)` tactile button/row bounce; top-right **Ambient Status Pill** (`运行中 N · 待你处理 M`, hiding `M=0`, 2-tab inline approval/stop & `action_journal`/`browser-vault` Undo timeline + single-box MCP paste & `401` inline `修密钥`); global **`⌘.` / `Ctrl+.`** capture-phase emergency stop (1st press stops focused turn preserving draft, 2nd press within `500ms` stops fleet); and `0ms` optimistic `rAF` token-streaming Mock Coordinator speaking in concise human-colleague prose (zero pre-tool transitional fluff, zero card echoing).
- [x] **P1 — MCP Gateway Context Economy & Production Coordinator Prompt-Split Cutover (`feat/oar-p1-p2-overnight`)**:
  - **[P1-1 / Track 2A] Dual-Path On-Demand MCP Tool Loading**: `clientInfo.name` sniffing on local `0600` Unix Socket MCP Bridge (`claude-code` -> `ENABLE_TOOL_SEARCH=auto:5` + `_meta["anthropic/alwaysLoad"]`; non-Claude CLIs >20 tools / >=30KB schema -> fixed `mcp_search_tools` + `mcp_call_tool` meta-tools with exact-match + BM25F, zero `tools/list_changed` Prompt Cache invalidation).
  - **[P1-2 / Track 2B] 8KB MCP Result Gate + 64MB Session LRU + JMESPath `query_result`**: Intercept >8KB stdio & Streamable HTTP MCP outputs into a 64MB byte-bounded session LRU, return 3-level JSON shape + 2KB sample + `resultId`, and expose pre-authorized `query_result` via zero-CVE JMESPath (`@aws-lambda-powertools/jmespath`) + line-slice/`contains` text fallback (ban `jsonpath-plus`).
  - **[P1-3 / Track 2C] Zero-Credential SaaS Token Broker (`connector-broker.ts`)**: Last-hop `Authorization: Bearer <vault_token>` proxy to official Streamable HTTP MCP endpoints (Linear, Stripe, GitHub); Notion, Slack, and other SaaS connectors reach Cairn through the remote MCP directory or Composio.
  - **[P1-4 / Track 4 Backend] Production Coordinator `201 Created` Single-SSE & `prompt-split.ts` 8-Turn Re-Anchor**: Port P0's zero-preamble human-colleague prompt rules, byte-identical `Stable Prefix` / `Volatile Tail` split, 8-turn `F........F..` stateful CLI re-anchor, and `fetch + ReadableStream` `visibilitychange` `0ms` SSE fast-reconnect (`410 Gone` snapshot fallback) into `apps/server/src/coordinator/`.
- [x] **P2 — Desktop Zero-Disruption Updater, Parallel Boot, Daily Allowance Ledger & FTS5/Scheduler Hardening (`feat/oar-p1-p2-overnight`)**:
  - **[P2-1 / Track 5.1] Zero-Disruption Desktop Auto-Update**: Decouple background download from restart (ban window-`blur` auto-restart), add `stable`/`canary` dual channels, dual `12h` check/nudge cooldowns, and 4-way activity census (`activeAgentTurns === 0`, `liveLocalPtys === 0`, `unsentDraftCount === 0`, `systemIdleTime >= 30m`).
  - **[P2-2 / Track 5.3] 3-Stage Parallel Desktop `boot()`**: T0 cached window shell (`backgroundColor` + `revealFallbackTimer`) || T1 cached `shell-env.json` seed + embedded server startup + non-interactive `-lc` background env refresh || T2 post-paint `Promise.allSettled` remote/OAuth probes.
  - **[P2-3 / Track 5.4] Unified CDP Live Browser Canvas (`BrowserPane` + `BrowserLiveView`)**: DuskBot-aligned rounded browser frame + real `agent-browser` tabs/toolbar + `createImageBitmap` `<canvas>` with per-frame `ack` backpressure and `400ms` settle frame.
  - **[P2-4 / Track 6A Backend] Universal Single-Box MCP Paste Parser & 8s Bounded Handshake**: Waterfall sniffer (URL / `cursor://` / `claude|codex|gemini mcp add` / `npx|uvx|docker` / headless JSONC fragment + `$VAR` slot extraction), 5-layer command-injection guard, `8s` `AbortController` + process-tree reaper, and `401/403` inline `Fix key` reconnect.
  - ~~**[P2-5 / Track 6B Backend] `Allow a daily amount` & 3-Tier Undo**~~: *Intentionally dropped per owner decision (2026-12-10) — single-approval cards + `action_journal` + `browser-vault` suffice at current stage.*
  - **[P2-6 / Track 6C Backend] SQLite FTS5 Bigram+Trigram Dual Index (`⌘K`) & `croner` 12h Misfire Coalescing**: App-layer CJK Bigram `unicode61` (`contentless_delete=1`) + compact `trigram(detail='none', columnsize=0)` solving 2-char Chinese `0`-hit `MATCH` bug; `croner` 12h wake-settle single catch-up (`skipped_expired` past 12h, reset `nextRunAt` on re-enable). (`CAIRN_DRY_RUN=1` intentionally dropped per owner decision in favor of isolated real E2E.)

---

## 10. Full-Repo Debloat, First-Principles Pruning & Orca/Eta Benchmark Record (2026-12-09)

Benchmarked systematically across **`stablyai/orca` (v1.4.300)** (Bot mode, Connectors, Automations `--precheck` & circuit-breaker, Managed Accounts + Runtime Home Materialization, `orcad`, Diff annotations, Terminal ⇄ Native Chat handoff) and **`0xfe-project/eta` (`v0.5.1-rc.7+`)** (`@botiverse/oar`, `@earendil-works/pi-ai`, Captain coalesced wakes, single JSONL stream, iLink WeChat, Prompt Cache prefix freeze):

### 10.1 Core Architectural Red Lines
1. **Strict Ban on CPA (`CLIProxyAPI` / `@cpajs/*`)**: Never route subscriptions through CPA MITM/proxy due to vendor OAuth account-ban risk. All earlier mentions of `@cpajs/cpa` in Sections 1–3 & 8 are permanently superseded.
2. **First-Principles Pruning Before Package Extraction (No Fake Packages)**:
   - Always audit whether a product feature should exist at all **before** refactoring or extracting it into `packages/*`. Unneeded legacy subsystems (VNC/WebRTC desktop control, resident IMAP/SMTP daemon, `/git/*` bare-Git CGI, `skill-learning.ts`, `design*`, `retry-lessons.ts`, `tailscale-serve.ts`) are **deleted outright**, never wrapped into standalone packages.
   - Never create single-consumer packages: UI modules used solely by `apps/web` (stream view, diff viewer, preview iframe, `@xterm/xterm` drawer) remain inside `apps/web/src/`. Extract workspace packages **only** when genuinely shared across 2+ runtimes (`apps/server` + `apps/daemon` + `apps/web`).
3. **Unified Multi-Harness OAuth Refresh & Zero-Split-Brain Failover**:
   - Single `CredentialVault + ProviderCredentialStateMachine` across Coordinator and Workers (retiring per-vendor 1,000-LOC `*-subscriptions.ts` silos).
   - Mutex-locked Single-Flight OAuth Refresher (`@earendil-works/pi-ai` `OAuthAuth` / standard OAuth 2.1 refresh): proactively refreshes idle managed accounts; defers refresh while a live native CLI session holds a rotating token and reads back rotated credentials on session drain (`stablyai/orca#21935`, `stablyai/orca#26801`, `https://orca.dev/docs/agents/codex-hot-swap`).
   - Declarative ~20-line `Runtime Home Materializer` (`claude -> CLAUDE_CONFIG_DIR`, `codex -> CODEX_HOME`, isolated XDG/`HOME` with `.gitconfig`/`.ssh` symlinks) injected via `SessionOptions.env`.

### 10.2 Owner-Locked Keep / Cut / Replace Matrix & Benchmark Evidence

| Subsystem | Measured Cairn LOC | Benchmark Evidence (`stablyai/orca` & `0xfe-project/eta`) | Locked Cairn Action (2026-12-09) |
|---|---|---|---|
| **Static Model Catalog** (`provider-preset-data.ts`) | 14,977 (+ ~277 glue) | Eta uses `@earendil-works/pi-ai` built-in/dynamic registry; Orca queries native CLI model pickers. | **Replace** with `@earendil-works/pi-ai` (~120 LOC). |
| **Desktop Shell & Updaters** (legacy Electron shell + `update-*.ts` + Swift tray) | ~14,158 | Electron + 15 custom updater files is heavy; Tauri 2 official plugins hit `< 120 MB` idle RAM. | **Migrate** to **Tauri 2** + `tauri-plugin-updater` (~450 LOC). |
| **Full-Desktop VNC/WebRTC Stack** (`computer/*`, `machine-computer*.ts`, `webrtc-*.ts`) | ~9,496 | Both Orca (`orca#19267`) and Eta have **0 LOC** of VNC/WebRTC remote desktop; web tasks use CDP browser + persistent profiles (`https://orca.dev/docs/browser/profiles`). | **DELETE OUTRIGHT** (drop `noVNC`, `rfb2`, `werift`); keep only CDP `Playwright`/`agent-browser` + 3A preview sandbox (~300 LOC). |
| **External IM & Email Channels** (`services/im/*` 4,170 + `mail-*.ts` 1,339) | 5,509 | Orca supports Slack/GitHub/Linear/Webhook (`https://orca.dev/docs/bots/connectors`, Gmail draft-only); Eta core supports Telegram/Discord/WeChat official iLink (`eta#1156`, `#1168`); OpenClaw uses `@slack/bolt` Socket Mode (`https://docs.openclaw.ai/channels/slack/transports`); neither streams body tokens into IMs (`orca#59096`, `orca#45757`). | **Keep WeChat** (`im/wechat.ts` 738 LOC official iLink long-polling); **Keep Slack** via `@slack/bolt` Socket Mode (replace 898-LOC `im/slack.ts`); **DELETE `mail-*.ts`** (1,339 LOC; use external MCP on demand). Web/Desktop streams live tokens; IMs send status receipt + 1 final reply. |
| **Skills & Silent Auto-Learning** (`skill-*.ts` 3,397, incl. `skill-learning.ts` 1,096) | 3,397 | Zero silent background `SKILL.md` rewriters in Orca, Eta, Claude Code, or Codex. Orca uses `.agents/skills` + SHA-256 tamper protection (`Left alone`, `https://orca.dev/docs/cli/skills`). Silent auto-generated skills degrade accuracy ~3% & raise cost +20–23% (ETH Zurich `https://arxiv.org/html/2602.11988v1`), invalidate Prompt Cache (`eta#1259`), and risk persistent poisoning (CSA `https://labs.cloudsecurityalliance.org/research/csa-research-note-skill-md-agent-context-poisoning-20260506/`). | **DELETE `skill-learning.ts`** (1,096 LOC); keep `.agents/skills` loader + shallow Git import + SHA-256 user-edit guard + foreground on-demand `skill-creator`. |
| **Dual Memory Consolidation** (`memory-consolidation.ts` + `memory.ts`) | ~3,282 | Orca & Eta use plain file-based `AGENTS.md` / Markdown memory + fast lexical/FTS lookup without dual background LLM consolidation loops. | **DELETE** dual background consolidation; replace with locked Markdown section reader/writer + SQLite FTS5 (~250 LOC). |
| **Triple Git + `/git/*` Bare-Git CGI** (`routes-git-hosting.ts` 85 + 3x `git.ts` 3,054) | 3,139 | Both Orca (`https://orca.dev/docs/ways-to-run`) and Eta (`eta#783`) have **0 LOC** of self-hosted bare-Git CGI; non-repo tasks use plain folders (`https://orca.dev/docs/model/multi-repo-projects`), multi-host uses standard Git remotes + target-host local worktrees. | **DELETE `/git/*` CGI & `personal-space` bare repo**; unify `server` + `daemon` Git ops onto `simple-git >= 4.1.0` (~280 LOC). |
| **Peripheral Bloat** (`design*` ~1,500 + `retry-lessons`/`reliability-report` ~900 + `tailscale-*` ~750) | ~3,150 | Orca & Eta rely on sandboxed HTML/port preview + standard Diff review rather than bespoke Excalidraw/design-comment servers or Tailscale CLI wrappers. | **DELETE OUTRIGHT** (`design*`, `vendor-open-design`, `retry-lessons.ts`, `reliability-report.ts`, `tailscale-serve.ts`, `tailnet-peers.ts`). |
| **Remaining Core Replacements** (`shell-env`, MCP SDK, OAR runtime, JSONL trace, `octokit`/`croner`, `VACUUM INTO` backup, Hono `hc`, `knip`) | ~18,000+ | Replace hand-rolled protocols & duplicate projections with battle-tested upstream packages. | **Replace** with `shell-env`, `@modelcontextprotocol/sdk`, `@botiverse/oar`, `octokit`, `croner`, SQLite `VACUUM INTO` + `tar`, Hono `hc<AppType>`, `@pierre/diffs`, `@xterm/xterm`, `knip`. |

### 10.3 Four High-Value `stablyai/orca` Features (+ Proven Orca/Eta Engineering Guards) Adopted into Cairn
1. **`.worktreeinclude` + `sharedDirectories` / `wait-for-setup` & Safe Worktree GC (`https://orca.dev/docs/model/orca-yaml`, `https://orca.dev/docs/model/worktrees`)**:
   - On Worker worktree creation, automatically copy untracked gitignored files matching `.worktreeinclude` (`.env`, `.env.local`, local certs), optionally symlink heavy shared caches (`sharedDirectories: [node_modules, .cache]`), and support `wait-for-setup` startup gating.
   - **Safe Worktree Cleanup Guard**: Never auto-delete a worktree with uncommitted edits or unpushed commits (`orca#44715`); archive thread/PR summary metadata before directory removal so historical session context is never orphaned (`orca#59580`).
2. **Diff Line-Level Annotations -> `Send to agent` + `Fix with AI` (`https://orca.dev/docs/recipes/review-ai-diff`, `https://orca.dev/docs/review/commit-push`)**:
   - In `@pierre/diffs` Inspector tab, click `+` beside any diff line to queue multiple `file:line` review notes across files, dispatch them as **one structured anchored rework prompt** (`Send to agent`), and keep notes pinned across agent edits until resolved.
   - Surface a one-click **`Fix with AI`** button on failed pre-commit hooks or failed GitHub PR CI checks (feeding failure logs + staged diff without bypassing hooks).
3. **Zero-Token Scheduled `--precheck` Gate + Downshifted 3-Strike Circuit Breaker + `skipIfRunning` (`https://orca.dev/docs/cli/automations`)**:
   - Allow schedules/routines to attach `precheckCommand` (with `precheckTimeoutSec`, default `60s`), executed **concurrently** per due schedule (avoiding `orca#41722`'s global serial precheck tick-drop bug). Exit `0` wakes the Agent; non-zero exits record `skipped_precheck` with **`0` LLM token spend** (manual `Run now` bypasses `precheckCommand`).
   - Support **`skipIfRunning`** overlap protection (fixing `orca#19855`) and downshift **`DISPATCH_CIRCUIT_BREAK_FAILURES = 3`** directly into scheduled routines (fixing `orca#11401` where Orca only had 3-strike circuit-breaking in Orchestration): auto-pause recurring schedules and notify Owner after 3 consecutive runtime/dispatch failures.
4. **Attention Keyboard Loop (`Cmd+K` / `Cmd+Shift+K`), Chunked Remote Clipboard Paste & Anti-Spam Notifications (`eta#1262`, `orca#12577`, `orca#5263`, `orca#47353`, `https://orca.dev/docs/notifications`)**:
   - **Keyboard Navigation**: Replace permanent sidebar search clutter with `Cmd+K` unified Search/Jump Palette (`eta#1262`), plus **`Cmd+Shift+K` (`jumpToNextAttention`)** to jump immediately to the next session blocked on `waiting_question` / `waiting_approval` / `rate_limited` (passing keystroke through if none blocked).
   - **Remote Screenshot Paste**: Intercept `Cmd+V` / drag-drop images in composer & terminal -> upload in ~700 KB chunks (30s timeout/chunk) to remote Runner temp path -> inject path + render top-4 recent image thumbnail chips.
   - **5-Layer Notification Restraint & Optional Hibernation**: Suppress sound/popup when window is focused on that thread (`orca#19858`); default mobile push to `needs-input` only (`orca v1.4.246`); filter dispatched child workers out of Needs You inbox (`orca#10512`); lock unresolved `needs-input` items from accidental `Clear`; optionally hibernate idle completed agent processes after 30 min and transparently `--resume` on tab return (`https://orca.dev/docs/agents/hibernation`).
5. **Markdown Memory Safety & External IM Security Guards (`eta#783`, `eta#1257`, `eta#1259`, `eta#1168`, OpenClaw Pairing)**:
   - **Memory File Safety**: Guard Markdown memory writes with a file mutex + atomic temp-file `rename` preserving hand-written sections (`eta#1257`); **freeze memory prefix snapshot per session** (appending mid-session changes at the tail) so Anthropic/OpenAI Prompt Cache hit rates are never invalidated (`eta#1259`); use deterministic non-LLM size rotation + 30-day `_removed.md` soft-delete trash (`eta#783`) + SQLite FTS5 search.
   - **External IM Hardening**: Persist WeChat sender `context_token` across restarts & skip unreachable senders (`eta#1168`); enforce strict Owner User ID allowlist / 8-char non-ambiguous Pairing Code (`1h` TTL, max 3 pending requests, separating DM chat access from admin commands); enforce the 3-step non-streaming IM reply contract (pickup reaction/typing -> optional >15s deep-link status card -> code-fence-safe chunked final message on turn settle).
   - **Web/Desktop Full Streaming Parity**: Ensure both Coordinator (`HomeC`, eliminating `coordinator/index.ts` full-turn text buffering via `publishTextDelta` -> `liveTextStore` + `streamdown`) and Worker (`StreamView`) stream real-time `text_delta`, `thinking`, and `tool_call` frames over cursor-resumable SSE.

### 10.4 Rationalized Shared Package Boundary (Replacing the Old 6-Package Draft)
Per §10.1's No-Fake-Package rule, only multi-runtime shared contracts/utilities live under `packages/`:
- `packages/shared` (or `@cairn/client-contracts` + `@cairn/git` shared by `apps/server`, `apps/daemon`, and `apps/web`: Hono `hc<AppType>` RPC types, `RecordStream` schemas, `shell-env` sanitizer, `simple-git` helpers).
- `packages/oar-runtime` (and/or `@cairn/mcp-gateway` shared between `apps/server` Coordinator OAR supervisor and `apps/daemon` Worker OAR Runner, including `HostTools` & zero-credential `0600` Unix-socket `stdio` MCP bridge).
- Do **not** create `@cairn/computer-use`, `crates/cairn-capture`, `@cairn/channel-bridge`, `@cairn/stream-ui`, or `@cairn/preview-sandbox` (either deleted per 6B/6D or kept cleanly inside `apps/server/src/services/im/` and `apps/web/src/`).

### 10.5 Verified Upstream API & Edge-Case Contracts (Preserve for Wave 1/2 Implementation)
1. **`shell-env` (`^4.0.3`) & `@botiverse/oar` `null` Tombstones**:
   - `SessionOptions.env` in `@botiverse/oar` overlays `process.env` (`string` sets, `null` unsets). Simply `delete`-ing keys in JS leaves them inherited by child processes! `sanitizeWorkerEnvironment` **must** emit `{ [key]: null }` tombstones for stripped host keys (`CAIRN_*`, `OTEL_*`, `CLAUDECODE`, ambient `CLAUDE_CONFIG_DIR`/`CODEX_HOME`, and unapproved billing keys like `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`) while preserving `OAR_SUBAGENT_DEPTH` and short/path non-secret values (`SSH_AUTH_SOCK`).
2. **`@earendil-works/pi-ai` (`^1.8.0`) Subpath Imports**:
   - Root `@earendil-works/pi-ai` omits static catalogs for tree-shaking; import `builtinProviders`, `getBuiltinProviders`, `getBuiltinModels` from **`@earendil-works/pi-ai/providers/all`** and `getSupportedThinkingLevels` from `@earendil-works/pi-ai` (filtering out classifier-only providers with 0 chat models; `xhigh` and `max` thinking levels are opt-in via `thinkingLevelMap`).
3. **`simple-git` (`^4.2.1`, Fixing `AIKIDO-2026-996040` / `GHSA-24pq-g7mp-w876`)**:
   - Use v4 named export `{ simpleGit }` with `strict: true`, explicit `allowEnvironment` for isolated `HOME`/`XDG_CONFIG_HOME`, and a custom `errors(error, result)` hook so silent non-zero exit codes with empty `stderr` (`merge-tree`, `merge-base --is-ancestor`, `show-ref --quiet`) are never treated as success. Make `removeWorktree` idempotent (`git worktree prune` + residual dir cleanup, fixing `orca#21763`).
4. **MCP SDK v2 (`@modelcontextprotocol/client` + `@modelcontextprotocol/server`, `zod ^4.2.0`) & Zero-Credential Bridge**:
   - Enforce `expectedIssuer` (SEP-2352), AES-256-GCM encrypted token persistence (SEP-2207), and SQLite `BEGIN IMMEDIATE` mutex + double-checked 401 token replay (`orca#38618`, `orca#55389`).
   - Bind per-session ACLs (`get_secret`, read-only hints) to a `0700`-dir / `0600` Unix Domain Socket (`s-<nonce>.sock`) and pass a pure `{ command, args }` stdio bridge (**zero `env`, zero `headers`**) to OAR sessions so `antigravityRefusedSessionOptions.mcpServerCredentials` never rejects (`orca`, `Kaze#65`, `Kaze#86`).
5. **Multi-Harness `RuntimeHomeMaterializer` & `SingleFlightOAuthRefresher` Gotchas**:
   - Never mutate default `~/.claude` or `~/.codex` (`orca#6234`); materialize `0700` per-account runtime homes, symlink non-sensitive user config/dotfiles (`.gitconfig`, `.ssh`, `settings.json`, `AGENTS.md`, `skills`, fixing `orca#23434`), and set `cli_auth_credentials_store = "file"` in isolated `CODEX_HOME/config.toml` (`orca#13746`).
   - Pin session `resume` affinity to the original `accountId`'s runtime home so CLI transcripts resolve (`orca#26499`).
   - On macOS, Claude Code uses scoped Keychain service `Claude Code-credentials-<sha256(configDir).slice(0,8)>` (`orca#26801`, `orca#36440`).
   - Run headless background refresh independent of UI focus (`orca#18463`) via Node native HTTP (not Chromium UA); defer while live CLI leases > 0, and on `1 -> 0` lease drain **immediately read back** CLI-rotated tokens and trigger compensation refresh if near expiry (`orca#21935`). When `refusedSessionOptions` includes `'env'` (in-process `pi-durable`), inject in-memory `CredentialStore` / bearer token directly.

---

## 11. GUI (Chat) ⇄ TUI (Terminal) Same-Session Switching Specification (Plain-Language Model & OAR vNext 3B Integration)

### 11.1 Plain-Language Explanation (Zero Jargon)
Why can Orca switch between the **pretty Chat window (GUI)** and the **black command-line Terminal (TUI)** at any time while keeping the **exact same conversation**?
1. **They share one "notebook" on disk**: Tools like Claude Code and Codex automatically write every single message and code edit into a local chat-log file on the hard drive (each conversation has an ID, like `会话 #123` -> `123.jsonl`).
2. **GUI and Terminal are just two different "readers/writers" opening that same file**:
   - **In GUI mode**: Cairn runs Claude/Codex invisibly in the background and renders that notebook as clean chat bubbles, clickable file diffs, and approval buttons.
   - **In Terminal mode**: You open that exact same `会话 #123` inside a real command-line terminal (`claude --resume 123` or `codex resume 123`), so you see Claude Code's native terminal screen and can type slash commands like `/compact` or `/cost`.
3. **The "One Pen at a Time" rule (Handoff)**:
   - Just like two people cannot scribble in the exact same paper notebook at the exact same second without making a mess (which caused Orca's split-session bug `orca#51698`), **only one side holds the pen at a time**.
   - When you click **"Switch to Terminal"**: Cairn waits a moment for the current reply to finish writing (or stops it if you ask), closes the invisible background GUI worker, locks the GUI input box with a banner (*"This conversation is currently open in Terminal"*), and immediately opens the Terminal drawer running `claude --resume 123` in the exact same folder and account.
   - When you exit the Terminal (or click **"Back to Chat"**): Cairn closes the terminal process, reads whatever new lines you chatted in the terminal from `123.jsonl` so they appear in your Chat history too, and unlocks the GUI input box.

### 11.2 Concrete ~150-LOC Cairn Implementation Over Decision 3B (`@xterm/xterm` Drawer)
- **Why not Orca v1's "always-on hidden terminal" (`orca#30613`, `orca#27161`)**: Keeping a hidden terminal alive behind every chat wastes RAM, breaks mobile text wrapping (`orca#30095`), and requires fragile fake-keystroke injection into terminal prompts. Orca v2's **`--resume <id>` exclusive handoff** (`orca#22858`, `orca#27183`, `https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/session-history.mdx`) avoids all of those bugs.
- **State Machine per `cairnSessionId`**: `OAR_ACTIVE` -> `HANDOFF_DRAINING` (wait for active turn settle or user-confirmed abort) -> `TUI_ACTIVE` (spawn PTY in Decision 3B's `@xterm/xterm` WS drawer using the session's exact `worktreePath` + materialized `SessionOptions.env` + CLI resume command: `claude --resume <id>`, `codex resume <id>`, `pi --session <file>`) -> on PTY exit, incrementally sync newly appended native CLI transcript turns into `OarStreamRecordPump` (`globalSeq` JSONL) and return to `OAR_ACTIVE`.

---

## 12. Live `tw-dev` Environment & Seamless Handoff Runbook (2026-12-09 02:05 PST)

### 12.1 Live Process & Multiplexer State on `tw-dev` (`gcloud_tw`)
The background process running on `tw-dev` is **`rex` (`v1.0.1`, PID `3495132`, socket `unix:///run/user/1001/rex/server.sock`)** hosting a live **`agy -c` Orchestrator (`PID 997290`, Gemini 4 Neon · `xhigh`)**:
- **Rex Session**: `solar-bluff` (ID: `d07b14`) — already paired to client `xmon's MacBook Air` (`Rex 1.0.1-preview.1`, Client ID `36f47b`).
- **Active `agy` Block**: Window `1` (`b2b053`) -> Block **`8c1dfa`** (`shell`, running `agy -c`).
  - **Current `agy` Screen Status**: Idle at prompt `>`, awaiting your confirmation after completing `feat/w1-ui-stream-xterm` (`2e109c5e3`, fusing classic `RunTraceDialog` + `Trace | Stream` toggle onto unified `OarStreamView`, with typecheck, biome, 28 unit tests, and 36 Playwright E2E tests all green; live preview running on `http://100.106.216.59:8978/wave1-real-verify/` and `http://127.0.0.1:18799/app`).
- **Server Memory Headroom (`free -h`)**: `31 GiB` total, `11 GiB` used, **`19 GiB` available** (healthy).
  - *Housekeeping note*: There are old multi-day trial processes (`PID 2669239` `v2-pi-durable-swift` 3d old; `PID 3274355` & `3274369` stuck `claude` weekly cron probes 2d old; 4x `fix-b1-pack-ops` server instances `PID 1293085..1298902` 4h old) that can be reaped safely anytime to free ~2 GiB RAM.

### 12.2 Repository & Worktree Handoff Map (`/home/xmon/Code/AgentProjects/cairn`)
- **`origin/main` HEAD**: `3532e3ec2` (all 4 Wave 1 core branches landed on `main`).
- **Authoritative Checklist**: `docs/oar-vnext.md` (synced from `docs/oar-arch-checklist`).
- **Wave 1 Landed on `main` (4 Branches)**:
  1. `w1-backup-sqlite-tar` -> `main` `7a90250da` (SQLite `VACUUM INTO` + standard `tar` stream backup)
  2. `w1-ui-stream-xterm` -> `main` `f7a16d435` (unified `RunTraceDialog` `Trace | Stream` + Coordinator `publishTextDelta` live text streaming + `@xterm/xterm`)
  3. `w1-server-trace-croner` -> `main` `92e491f42` (drop dead step-trace projection + switch schedules to `croner`)
  4. `w1-scripts-knip-gate` -> `main` `3532e3ec2` (replace bespoke `dead-runtime-exports` gate with `knip`)
- **Wave 1B Mature-Library Swaps (6 Branches Committed Locally, Cross-Reviewed 0 Blocker / 0 Bug, Pending Real Verification)**:
  1. `gemini-w1-shell-env` (`db356382b`): `shell-env` + `null` tombstone host env sanitizer + audited `get_secret` HostTool.
  2. `gemini-w1-pi-catalog` (`c2063ecab`): `@earendil-works/pi-ai/providers/all` dynamic catalog (net -14,878 LOC).
  3. `gemini-w1-git-pkg` (`d7b76c72b`): Unified `@cairn/shared/git` over `simple-git@4.2.2` (`strict: true`, custom `errors` hook, idempotent `removeWorktree`).
  4. `gemini-w1-client-contracts` (`3de0c9b08`): Chained Hono `AppType` + `hc<AppType>` typed RPC contracts.
  5. `w1b-mcp-octokit` (`9cbb7fd07`): `@modelcontextprotocol/sdk` zero-credential `0700`/`0600` UDS stdio bridge + SEP-2352/2207 + `octokit`.
  6. `w1b-oauth-runtime-home` (`1088443ad`): `RuntimeHomeMaterializer` + `SingleFlightOAuthRefresher` (zero CPA).
- **Wave 2 Surgical Pruning & Orca-Gem Slices (Exact Keep vs. Delete Guards)**:
  - **Migration Guardrail (CRITICAL)**: Never delete committed historical `apps/server/drizzle/0*.sql` files (protected by `migration-main-gate.mjs` & `drizzle-drift-gate.mjs`); retire Drizzle TS table definitions and add forward `DROP TABLE` SQL migrations cleanly. Keep all 4 core CI gates green (`typecheck`/`biome`/`build`/`vitest`, Drizzle drift, secret/public-content scan, broken-ref/import-cycle gate).
  1. **Slice W2-A (Delete 9,496-LOC VNC/WebRTC Full-Desktop Stack, Keep CDP Browser)**:
     - *Delete in `apps/daemon`*: `src/computer-skills.ts` and all 25 desktop/RFB/capture files in `src/computer/*` (`rfb-server.ts`, `rfb-refusal.ts`, `desktop-screen.ts`, `desktop-accessibility.ts`, `real-display.ts`, `real-screen.ts`, `capture-helper.ts`, `capture-protocol.ts`, `contained-spawn.ts`, `control-pty.ts`, `dispatch.ts`, `frame-poster.ts`, `host.ts`, `host-screen*.ts`, `input-fence.ts`, `own-browser.ts`, `presence.ts`, `provider.ts`, `screen-*.ts`, `staging.ts`, `user-idle.ts`, `view-input.ts`) + their `test/computer-*.test.ts` & `test/own-computer-daemon.test.ts`; **KEEP** `src/computer/agent-browser.ts` & `src/computer/agent-browser-stream.ts` (relocating to `src/browser/` cleanly).
     - *Delete in `apps/server`*: `routes-computers.ts`, `routes-computer-screen.ts`, `services/machine-computer.ts`, `services/machine-computer-presence.ts`, `services/webrtc-host.ts`, `services/webrtc-signal.ts`, `services/computer-access.ts`, `services/computer-activity.ts`, `services/computer-call-store.ts`, `services/computer-control.ts`, `services/computer-feed.ts`, `services/computer-handoff.ts`, `services/computer-screen.ts`, `services/computer-skills.ts`, `services/computer-steps.ts`, `services/computer-thread.ts`, `services/own-computer.ts` (+ associated `test/*computer*.test.ts`), while keeping lightweight CDP `agent-browser` wiring.
     - *Delete in `apps/web` & legacy Electron shell*: `computer-screen.tsx`/noVNC viewer components, legacy `own-computer.ts` and `novnc-measure.mts`, and remove `@novnc/novnc`, `rfb2`, `werift` from `package.json`.
  2. **Slice W2-B (Channels & Resident Mail Pruning)**:
     - *Delete Mail Daemon (1,339 LOC)*: `apps/server/src/routes-mail.ts`, `services/mail-accounts.ts`, `services/mail-connector.ts`, `services/mail-imap.ts`, `services/mail-smtp.ts`, `services/mail.ts`, `test/mail-*.test.ts`, and Mail settings UI.
     - *Keep & Harden IMs*: Keep `services/im/wechat.ts` (738 LOC official Tencent iLink long-polling + persistent `context_token`); replace 898-LOC `services/im/slack.ts` with official `@slack/bolt` Socket Mode; enforce Owner allowlist / 8-char Pairing Code + 3-step non-streaming IM reply contract.
  3. **Slice W2-C (Skills Auto-Learning & Dual Memory Consolidation Deletion)**:
     - *Delete*: `apps/server/src/services/skill-learning.ts` (1,096 LOC), `apps/server/src/coordinator/memory-consolidation.ts`, `apps/server/src/services/memory-consolidation.ts`, `test/memory-consolidation-files.test.ts`, and heavy dual-consolidation paths in `services/memory.ts`.
     - *Implement*: `.agents/skills` + `~/.claude/skills` discovery with SHA-256 user-edit protection + foreground `skill-creator`; mutex-locked atomic Markdown memory (`eta#1257`) + session-start Prompt Cache prefix freeze (`eta#1259`) + deterministic size archive / 30d `_removed.md` trash (`eta#783`) + SQLite FTS5.
  4. **Slice W2-D (Bare-Git CGI & Peripheral Bloat Deletion)**:
     - *Delete Hosted Bare-Git & Personal-Space Bare Repo*: `apps/server/src/routes-git-hosting.ts`, `apps/server/src/services/personal-space.ts`, `test/personal-space-landing.test.ts` (switch non-code tasks to plain folders).
     - *Delete Bespoke Design Doodle System*: `apps/server/src/routes-design.ts`, `routes-design-share.ts`, `services/design.ts`, `services/design-comments.ts`, `vendor-open-design/*`, and Excalidraw/comment canvas UI (**preserve** minimal `withPreviewCsp` / `srcdoc.ts` HTML preview sandbox helper used by Decision 3A Deliverables Preview!).
     - *Delete Failure-Lesson Black Box & Hand-Rolled Tailscale Wrappers*: `apps/server/src/services/retry-lessons.ts`, `apps/server/src/reliability-report.ts`, `apps/server/src/reliability-report-cli.ts`, `apps/server/src/services/tailscale-serve.ts`, `apps/server/src/services/tailnet-peers.ts`, `apps/server/src/lib/tailnet-listener.ts`, `apps/server/src/lib/tailnet-owner-node.ts`, `apps/server/src/lib/tailscale-socket.ts`.
  5. **Slice W2-E (Orca 4 High-Value Gems + Section 11 GUI ⇄ TUI Same-Session Handoff)**:
     - `.worktreeinclude` + `sharedDirectories`/`wait-for-setup` + safe worktree GC; `@pierre/diffs` line-level annotations -> `Send to agent` + `Fix with AI`; schedule `--precheck` zero-token gate + `skipIfRunning` + 3-strike auto-pause circuit breaker; `Cmd+K` palette + `Cmd+Shift+K` `jumpToNextAttention` + 700 KB chunked remote clipboard screenshot upload + 5-layer notification restraint; and Decision 3B `--resume <id>` single-writer GUI ⇄ TUI handoff.

### 12.3 One-Step Handoff Commands
- **Directly in your MacBook Rex app**: Open Session `solar-bluff` -> Window `1` (Block `8c1dfa`), where `agy -c` is already waiting at `>`, and paste:
  `请先完整阅读 /home/xmon/Code/AgentProjects/cairn/.claude/worktrees/oar-arch-checklist/docs/oar-vnext.md 的第 9、10、11、12 节（最新拍板的裁剪与补齐定案）。先按顺序把已验证通过的 Wave 1 分支（w1-ui-stream-xterm、w1-server-trace-croner、w1-backup-sqlite-tar、w1-scripts-knip-gate）做 preflight 合入 main 并同步此 checklist 到 docs/oar-vnext.md，随后开启 /swarm 并行执行第 12.2 节的 Wave 2 五大裁剪与 Orca 细节补齐任务（W2-A 至 W2-E）。`
- **Or from any SSH terminal / new Gemini session**:
  - Inspect `agy` screen anytime: `/home/xmon/.local/bin/rex capture -b 8c1dfa --trim`
  - Send instructions directly into `agy`: `/home/xmon/.local/bin/rex send -b 8c1dfa "<指令文本>"` + `/home/xmon/.local/bin/rex send-key -b 8c1dfa Enter`
