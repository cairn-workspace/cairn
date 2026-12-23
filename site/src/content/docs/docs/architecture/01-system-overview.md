---
title: "01. System Overview & Deployment Topology"
description: "Cairn is a single-tenant, local-first coding-agent harness designed to run on hardware and model subscriptions owned by one operator. It splits cleanly into..."
---

Cairn is a single-tenant, local-first coding-agent harness designed to run on hardware and model subscriptions owned by one operator. It splits cleanly into a central control plane, outbound-only execution Runners, and thin clients connected over realtime invalidation.

## C4 Context

```mermaid
flowchart LR
  Owner["Owner (Desktop / Browser / Mobile)"] --> Clients["Cairn Clients (apps/web, apps/nsh, apps/tauri)"]
  Owner --> Chat["Chat Channels (Slack / WeChat)"]
  Clients --> Server["Control Plane (apps/server)"]
  Chat --> Server
  Server --> Github["GitHub (API / Webhooks / App Tokens)"]
  Server --> Providers["Model Providers & Subscriptions"]
  Runner["Machine Runner (apps/daemon)"] -->|"Outbound HTTPS / WSS"| Server
  Runner --> Repos["Local Git Repos & Worktrees"]
  Runner --> Tools["MCP Servers, Browser, Desktop CUA"]
```

## Container Architecture

| Container | Location | Responsibility | Runtime |
|---|---|---|---|
| Control Plane | `apps/server` | HTTP/SSE/WS API, SQLite + Drizzle persistence, Coordinator turns, task orchestration, merge queue, memory, schedules, IM | Node.js 24 (`Hono`) |
| Runner Daemon | `apps/daemon` | Outbound-only execution host (`cairn-runner`), worktree + CoW preparation, git receipt capture, skills/MCP sync, PTY, browser/desktop control | Node.js 24 |
| OAR Runtime Seam | `packages/oar-runtime` | Single adapter over `@botiverse/oar`, ACP harnesses, managed installs, MCP result gate | TypeScript library |
| Shared Contracts | `packages/shared` | Schemas, enums, protocol messages, constants, `site-config.json` | TypeScript library |
| Web Client | `apps/web` | React SPA served as static assets by `apps/server` or inside `apps/tauri` | React + TanStack Query |
| Native Client | `apps/nsh` | Native desktop app (macOS/Windows) with local-first host launcher and self-updater | Rust + TSX (`nsh`) |
| Tauri Shell | `apps/tauri` | Desktop wrapper around `apps/web` | Tauri |
| App Token Mint | `infra/app-token-mint` | Scoped Unix-socket GitHub App installation token minter | Node.js daemon |
| Docs & Marketing Site | `site` | Bilingual public manual, guides, architecture docs, ADRs | Astro + Starlight + `pele` |

## Deployment Modes

1. **Desktop local-first (`apps/nsh` / `apps/tauri`)**: Launches the control plane and a local Runner on the owner's machine. Switching to a remote server later uses host migration (`apps/server/src/services/system/host-migration.ts`) and `apps/nsh/src/api/this-computer.ts`.
2. **Always-on self-hosted server (`infra/compose/docker-compose.yml`)**: Runs `apps/server` behind Caddy (`infra/compose/Caddyfile`) with optional Litestream WAL replication (`infra/docker/litestream-config.mjs`). Laptops, Mac minis, and Linux VPS hosts join as outbound-only Runners.
3. **Private tailnet access (`docs/deploy/tailscale-mobile.md`)**: Owners authenticate over Tailscale identity (`tailscale serve` or the private Unix socket) with ambient CSRF checks enforced in `SECURITY.md`.
4. **Zero-LAN WebRTC remote access**: Uses `apps/server/src/routes/remote.ts` for signaling so phones and external browsers establish end-to-end encrypted DataChannels without exposing inbound ports.

## Key Boundaries

- **No direct client-to-daemon traffic**: `apps/web` and `apps/nsh` send every command through `apps/server`.
- **Single data owner**: Only `apps/server` opens SQLite (`apps/server/src/db/client.ts`); Runners operate on local filesystems and report state via `packages/shared/src/protocol/machine-wire.ts`.
- **Single OAR adapter**: Only `packages/oar-runtime` imports `@botiverse/oar`, guarded by `scripts/gates/oar-boundary-gate.mjs`.
- **Single public brand configuration**: `packages/shared/src/data/site-config.json` drives URLs, repo slug, and analytics across `site`, `README.md`, and `.github/workflows/site-deploy.yml`.

## Related Decisions

- [ADR-0003: SQLite WAL Single Control-Plane Database](/docs/adr/0003-sqlite-wal-single-control-plane/)
- [ADR-0004: Outbound-Only Runner WebSocket Protocol](/docs/adr/0004-outbound-only-runner-websocket/)
- [ADR-0006: Native nsh Client & Local-First Host Architecture](/docs/adr/0006-native-nsh-client-and-local-first-host/)
