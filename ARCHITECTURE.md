# Cairn Architecture

Cairn is a single-tenant, local-first agent harness. One always-on control plane (`apps/server`) coordinates work and stores truth in SQLite; outbound-only Runners (`apps/daemon`, using `packages/oar-runtime`) execute coding agents close to repositories and hardware; desktop and browser clients (`apps/web`, `apps/tauri`, `apps/nsh`) render state from bootstrap snapshots and realtime invalidation.

This file is the 5-minute bird's-eye codemap. For deep dives, read [`docs/architecture/`](./docs/architecture/) and the decision records in [`docs/adr/`](./docs/adr/). For module editing rules, read the nearest `AGENTS.md`. For canonical vocabulary, read [`CONTEXT.md`](./CONTEXT.md).

## System topology

```mermaid
flowchart LR
  Owner["Owner (Browser / nsh / Tauri / Slack / WeChat)"] --> Server["Control Plane (apps/server: Hono + SQLite)"]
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
| `packages/shared` | Pure TypeScript schemas, enums, protocol types, constants, and `site-config.json` | Single source of truth shared by server, daemon, web, nsh, and site |
| `packages/oar-runtime` | Single adapter seam over `@botiverse/oar`, ACP, harness discovery, and 8 KB MCP result gate | Enforced by `scripts/gates/oar-boundary-gate.mjs` |
| `apps/server` | Hono HTTP/SSE/WS control plane, SQLite + Drizzle schema, Coordinator, merge queue, memory, IM, schedules | Owns all user-visible state and immutable Drizzle migrations |
| `apps/daemon` | Outbound-only Runner CLI (`cairn-runner`), enrollment, worktree + CoW lifecycle, git receipts, skills/MCP sync, PTY/browser/desktop drivers | Holds no direct database access; reports via typed protocol |
| `apps/web` | Shared React SPA for browser/PWA and Tauri shell | Server responses are truth; TanStack Query is cache; design rules in `apps/web/DESIGN.md` |
| `apps/nsh` | Native desktop client (Rust + TSX via `nsh`), local-first host launcher, and self-updater | Reads `app-store` signals; UI imports no `nsh/updater` module |
| `apps/tauri` | Tauri desktop shell wrapping `apps/web` | Shares web frontend build and release packaging |
| `site` | Public bilingual marketing and docs site (Astro + Starlight + build-time `pele` Mermaid SVGs) | Deployed from `main` to Cloudflare Pages via `.github/workflows/site-deploy.yml` |
| `infra` | Docker Compose, Caddy, Litestream, systemd user units, launchd plist, `app-token-mint` | Host units managed solely via `scripts/ops/deploy/install-host-units.sh` |
| `eval` | Offline behavior suite, orchestration benchmarks, and harvest scripts | Grades Coordinator and worker behaviors deterministically |
| `integration` | Cross-package end-to-end tests (`site-search.test.ts`, server/daemon flows) | Exercises real running servers and browsers |
| `scripts` | Quality ratchets (`scripts/gates/`), landing queue (`scripts/ops/landing/`), deploy & verification tools | All gates wired into `.github/workflows/ci.yml` |
| `docs` | Canonical engineering architecture, ADRs, ops runbooks, security model, and TLA+ specs | Verified by `scripts/gates/docs-path-gate.mjs` |

## Dependency direction

```mermaid
flowchart TD
  Web["apps/web"] --> Shared["packages/shared"]
  Nsh["apps/nsh"] --> Shared
  Tauri["apps/tauri"] --> Web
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
- `apps/web` and `apps/nsh` never talk to `apps/daemon` directly; every action routes through `apps/server`.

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

### Architecture Decision Records (`docs/adr/`)

- [ADR-0001: Stay on Git Worktrees + CoW Instead of LayerFS](./docs/adr/0001-git-worktree-and-cow-over-layerfs.md)
- [ADR-0002: Isolate @botiverse/oar Behind One Runtime Seam](./docs/adr/0002-single-oar-runtime-boundary.md)
- [ADR-0003: SQLite WAL Single Control-Plane Database](./docs/adr/0003-sqlite-wal-single-control-plane.md)
- [ADR-0004: Outbound-Only Runner WebSocket Protocol](./docs/adr/0004-outbound-only-runner-websocket.md)
- [ADR-0005: @cairn/shared as the Single Source of Truth](./docs/adr/0005-shared-single-source-of-truth.md)
- [ADR-0006: Native nsh Client & Local-First Host Architecture](./docs/adr/0006-native-nsh-client-and-local-first-host.md)
- [ADR-0007: Commit-Bound Merge Confirmation Card Over Auto-Ship](./docs/adr/0007-confirmed-merge-card-over-auto-ship.md)
- [ADR-0008: TLA+ Models & Ratchet CI Gates](./docs/adr/0008-formal-tla-and-ratchet-ci-gates.md)

## Where to read next

- Agent and contributor rules: [`AGENTS.md`](./AGENTS.md), [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Domain vocabulary: [`CONTEXT.md`](./CONTEXT.md)
- Documentation index and ops runbooks: [`docs/README.md`](./docs/README.md)
- Security policy and threat model: [`SECURITY.md`](./SECURITY.md), [`docs/security/agent-isolation.md`](./docs/security/agent-isolation.md)
