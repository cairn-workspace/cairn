# Cairn Architecture

Cairn is a single-tenant, local-first agent harness. One always-on control plane (`apps/server`) coordinates work and stores truth in SQLite; outbound-only Runners (`apps/daemon`, using `packages/oar-runtime`) execute coding agents close to repositories and hardware; the native client (`apps/nsh`) renders state from bootstrap snapshots and realtime invalidation.

This file is the 5-minute bird's-eye codemap. For deep dives, read [`docs/architecture/`](./docs/architecture/). For automated invariants and remediation commands, run `node scripts/gates/list-gate-invariants.mjs`. For canonical vocabulary, read [`CONTEXT.md`](./CONTEXT.md).

## System topology

```mermaid
flowchart LR
  Owner["Owner (nsh / Slack / WeChat)"] --> Server["Control Plane (apps/server: Hono + SQLite)"]
  Server <--> Shared["Contracts & Schemas (packages/shared)"]
  Server --> Mint["App Token Mint (infra/app-token-mint)"]
  Runner["Machine Runner (apps/daemon)"] -->|"Outbound HTTPS / WSS"| Server
  Runner --> Oar["OAR Seam (packages/oar-runtime)"]
  Oar --> Harnesses["Coding Harnesses (Claude Code / Codex / pi / ACP)"]
  Runner --> Worktrees["Git Worktrees + CoW (local disk)"]
  Runner --> Devices["Browser / Own Chrome / Desktop CUA / PTY"]
```

## Monorepo codemap

| Path | Role | Key rule |
|---|---|---|
| `packages/shared` | Pure TypeScript schemas, enums, protocol types, constants, and `site-config.json` | Single source of truth shared by server, daemon, oar-runtime, nsh, and site |
| `packages/oar-runtime` | Single adapter seam over `@botiverse/oar`, ACP, harness discovery, and 8 KB MCP result gate | Enforced by `scripts/gates/oar-boundary-gate.mjs` |
| `apps/server` | Hono HTTP/SSE/WS control plane, SQLite + Drizzle schema, Coordinator, merge queue, memory, IM, schedules | Owns all user-visible state and immutable Drizzle migrations |
| `apps/daemon` | Outbound-only Runner CLI (`cairn-runner`), enrollment, worktree + CoW lifecycle, git receipts, skills/MCP sync, PTY/browser/desktop drivers | Holds no direct database access; reports via typed protocol |
| `apps/nsh` | Native desktop client (Rust + TSX via `nsh`), local-first host launcher, and self-updater | Reads `app-store` signals; UI imports no `nsh/updater` module |
| `site` | Public bilingual marketing and docs site (Astro + Starlight + build-time `pele` Mermaid SVGs) | Deployed from `main` to Cloudflare Pages via `.github/workflows/site-deploy.yml` |
| `infra` | Docker Compose, Caddy, Litestream, systemd user units, launchd plist, `app-token-mint` | Host units managed solely via `scripts/ops/deploy/install-host-units.sh` |
| `eval` | Offline behavior suite, orchestration benchmarks, and harvest scripts | Grades Coordinator and worker behaviors deterministically |
| `integration` | Cross-package end-to-end tests (`site-search.test.ts`, server/daemon flows) | Exercises real running servers and browsers |
| `scripts` | Quality ratchets (`scripts/gates/`), landing queue (`scripts/ops/landing/`), deploy & verification tools | All gates wired into `.github/workflows/ci.yml` |
| `docs` | Canonical engineering architecture, ops runbooks, security model, and TLA+ specs | Living docs kept next to what they describe |

## Dependency direction

```mermaid
flowchart TD
  Nsh["apps/nsh"] --> Shared["packages/shared"]
  Server["apps/server"] --> Shared
  Server --> Oar["packages/oar-runtime"]
  Daemon["apps/daemon"] --> Shared
  Daemon --> Oar
  Oar --> Shared
  Site["site"] --> Shared
```

- `packages/shared` never imports from `apps/*` or `packages/oar-runtime`.
- `apps/server` and `apps/daemon` communicate over versioned HTTP/WebSocket protocol payloads defined in `packages/shared/src/protocol/`.
- Only `packages/oar-runtime` imports `@botiverse/oar` directly; `apps/server` and `apps/daemon` consume its normalized seam.
- `apps/nsh` never talks to `apps/daemon` directly; every action routes through `apps/server`.

## Cross-cutting invariants

1. **Single control plane and single path**: One SQLite database in `apps/server` is the source of truth. Replaced paths are deleted in the same change.
2. **Outbound-only Runners**: Runners initiate HTTPS/WSS connections to the server; the control plane never requires inbound ports on user laptops or home labs.
3. **Human gate on irreversible merges**: Merging a task branch goes through the commit-bound merge card (`merge-confirm.ts` and `task-ship.ts`); newer commits retire stale cards.
4. **Isolated task workspaces**: Every task run owns one `conversationId`, one branch, and one git worktree (with CoW/dependency template reuse where supported).
5. **Redacted secret boundaries**: Secrets remain encrypted with `secretbox.key` on the server and are delivered only through audited per-step channels.
6. **Ratchet-enforced hygiene**: Import cycles, file-line hotspots, type escapes, source comments, OAR boundaries, magic constants, docs paths, and Mermaid diagrams are guarded in CI.

## Deep dives

### Architecture guides (`docs/architecture/`)

1. [01. System Overview & Deployment Topology](./docs/architecture/01-system-overview.md)
2. [02. Coordinator, Tasks & Helper Orchestration](./docs/architecture/02-coordinator-and-tasks.md)
3. [03. Merge Queue & Delivery Pipeline](./docs/architecture/03-merge-queue-and-delivery.md)
4. [04. Daemon Runners & Worktree Workspaces](./docs/architecture/04-daemon-runners-and-workspaces.md)
5. [05. OAR Runtime & Harness Boundary](./docs/architecture/05-oar-runtime-and-harnesses.md)
6. [06. Models, Accounts, Quota & Routing](./docs/architecture/06-models-accounts-and-routing.md)
7. [07. Storage, Memory, AutoDream & Skills](./docs/architecture/07-storage-memory-and-skills.md)
8. [08. Integrations, Chat Channels, Schedules & Computer Use](./docs/architecture/08-integrations-channels-and-computer-use.md)
9. [09. Clients, Realtime Sync & Local-First Experience](./docs/architecture/09-clients-realtime-and-local-first.md)
10. [10. Security, Formal Verification & Operations](./docs/architecture/10-security-verification-and-operations.md)
11. [11. Agent ADE Architecture Comparison](./docs/architecture/11-agent-ade-comparison.md)
12. [12. Protocol Contracts, Wire Schemas & Performance Budgets](./docs/architecture/12-protocol-contracts-and-schemas.md)
13. [13. Failure Modes, Recovery & FMEA Matrix](./docs/architecture/13-failure-modes-and-fmea.md)
14. [14. Domain Events & State Transition Catalog](./docs/architecture/14-domain-events-and-state-catalog.md)
15. [15. Contributor & Local Engineering Guide](./docs/architecture/15-contributor-engineering-guide.md)
16. [16. Agent Settings Control Plane](./docs/architecture/16-agent-settings-control-plane.md)
17. [17. Coordination Tool Routing & Cross-Thread Protocols](./docs/architecture/17-coordination-tool-routing.md)

## Directory Topology & Live Ratchets

<!-- BEGIN:DIRECTORY-TOPOLOGY -->
| Slice | Root | Target Buckets | Root Cap | Ratchet | Responsibility |
|---|---|---|---|---|---|
| `shared` (#8199) | `packages/shared/src` | `contracts/`, `tools/`, `roles/`, `models/`, `protocol/`, `prompts/`, `i18n/`, `ui-tokens/`, `node/` | 2 | `scripts/gates/architecture/ratchets/shared.json` | Shared contracts, Dune tool/role slots, model catalogs, wire protocol, prompts, i18n, UI tokens, and Node-only helpers. |
| `oar-runtime` (#8184) | `packages/oar-runtime/src` | `engine/`, `harnesses/`, `mcp/`, `prompt/`, `quota/`, `compaction/`, `usage/`, `bin/` | 2 | `scripts/gates/architecture/ratchets/oar-runtime.json` | Exclusive @botiverse/oar and @earendil-works/pi-ai adapter seam: unified AgentEngine, defineHarness (with listModels), HostToolsKernel MCP, prompt/quota/compaction/usage. |
| `server` (#8182) | `apps/server/src` | `db/`, `state/`, `accounts/`, `runtime/`, `memory/`, `search/`, `integrations/`, `machines/`, `system/`, `routes/`, `lib/`, `prompts/` | 2 | `scripts/gates/architecture/ratchets/server.json` | Control-plane API, Drizzle DB, Paseo-style single-writer state/ modules, accounts & system services, AgentEngine runtime, memory/search, integrations, machines, routes, and prompts. |
| `daemon` (#8186) | `apps/daemon/src` | `engine/`, `inventory/`, `workspace/`, `machine/`, `sync/`, `updater/`, `backend/` | 3 | `scripts/gates/architecture/ratchets/daemon.json` | Outbound-only runner daemon: execution engine, host/account inventory, workspace management, machine capabilities, skills/MCP sync, self-updater, and backend link. |
| `nsh-src` (#8183) | `apps/nsh/src` | `ui/`, `features/`, `store/`, `api/`, `i18n/`, `lib/` | 0 | `scripts/gates/architecture/ratchets/nsh-src.json` | Native client TSX layers with .desktop.* / .mobile.* suffixes (zero mobile/ silo): UI primitives, feature slices, reactive store, server API client, i18n, and stateless lib. |
| `nsh-root-tests` (#8200) | `apps/nsh` | `test/` | 0 | `scripts/gates/architecture/ratchets/nsh-root-tests.json` | Eliminates flat root apps/nsh/*.test.ts(x) files by relocating all tests into apps/nsh/test/<feature>/. |

- **Dune Slots (v1.0.0 FROZEN)**: `defineTool` (packages/shared/src/tools), `RoleProfile` (coordinator.ts, worker.ts, side-chat.ts, oneshot.ts), `defineHarness` (id, capabilities, quotaNormalizer, preambleFallback, translator, listModels), single-writer `apps/server/src/state/<entity>/{index.ts,internal/}`.

### Live Ratchet & Baseline Counts

| Source | Remaining | Detail |
|---|---:|---|
| `scripts/gates/architecture/ratchets/*.json` | 0 | 6/6 locked |
| `scripts/gates/api-route-ssot-baseline.json` | 0 | 0 hardcoded routes |
| `scripts/gates/dune-slot-ratchet.json` | 0 | 0 exceptions (max 0) |
| `scripts/gates/nsh-motion-baseline.json` | 51 | 19 files |
| `scripts/gates/nsh-reachable-baseline.json` | 0 | 0 entries |
| `scripts/gates/nsh-ui-ssot-baseline.json` | 0 | 0 files |
| `scripts/gates/platform-parity-ratchet.json` | 0 | ts=0, rust=0 |
| `scripts/gates/type-escape-baseline.json` | 1 | asUnknownAs=0, asAny=0, biomeIgnore=1 |
<!-- END:DIRECTORY-TOPOLOGY -->

## Intentional Boundaries & Test Restraint

- **Single root `AGENTS.md` vs external workspaces**: This repository enforces one root `AGENTS.md` under 40 lines and zero subdirectory `AGENTS.md` files (`scripts/gates/list-gate-invariants.mjs`). `apps/server/src/memory/subdir-agents-lazyload.ts` exists for external user repositories managed by Cairn, where nested `AGENTS.md` files remain valid.
- **Readable historical state vs retired execution paths**: Retiring an execution path (such as `helper` child sessions in `#9391` or legacy schema tables) removes dispatch, routes, tools, and UI creation paths while keeping historical enum values (`OarSessionKind = 'helper'`) and immutable `apps/server/drizzle/` migrations readable for existing user databases.
- **Live vs historical TLA+ suites**: `docs/tla/runtime/` models active control-plane, runner, and client state machines (paired with `Mut` negative controls). `docs/tla/merge-gate/` and `docs/tla/step-claim/` hold retired pre-OAR models marked `"retired"` in their `coverage.json`.
- **Workspace barrel visibility**: `scripts/ops/quality/hygiene-ratchet.mjs` (Knip) treats root barrel exports of `packages/shared` and `packages/oar-runtime` as public package surfaces. Retiring a feature requires tracing barrel re-exports to real `apps/*` callers so zombie contracts do not linger behind `export *`.
- **Test restraint**: Prefer observable behavioral tests (`cairn` CLI, isolated server and runner flows, reactive component interactions) and live filesystem/AST gates over white-box `readFileSync` source-string checks, line-count tests, or loops over retired directories.

## Where to read next

- Agent and contributor rules: [`AGENTS.md`](./AGENTS.md), [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Simplification surveys and tech-debt cleanup: [`.agents/skills/deslopify/SKILL.md`](./.agents/skills/deslopify/SKILL.md)
- Domain vocabulary: [`CONTEXT.md`](./CONTEXT.md)
- Documentation index and ops runbooks: [`docs/README.md`](./docs/README.md)
- Security policy and threat model: [`SECURITY.md`](./SECURITY.md), [`docs/security/agent-isolation.md`](./docs/security/agent-isolation.md)
