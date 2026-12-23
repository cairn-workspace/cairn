---
title: "09. Clients, Realtime Sync & Local-First Experience"
description: "Cairn ships two primary UI clients sharing the same server truth: the React web SPA (apps/web, also bundled inside apps/tauri) and the native Rust/TSX deskto..."
---

Cairn ships two primary UI clients sharing the same server truth: the React web SPA (`apps/web`, also bundled inside `apps/tauri`) and the native Rust/TSX desktop client (`apps/nsh`). Both render from one bootstrap snapshot and stay live via realtime invalidation.

## Snapshot + Invalidation Architecture

```mermaid
sequenceDiagram
  participant U as Client (apps/web or apps/nsh)
  participant S as Control Plane (apps/server)
  participant E as TeamStreamHub (events.ts)

  U->>S: GET /api/bootstrap (initial snapshot)
  S-->>U: Projects, todos, machines, models, auth state
  U->>S: Open SSE / WS with short-lived ticket
  S->>E: Subscribe team stream
  E-->>U: Lightweight invalidation / stream delta events
  U->>S: Refetch affected queries or append transcript rows
```

- **State ownership (`apps/web/AGENTS.md`)**: Server responses are truth, TanStack Query is cache, local state holds in-progress interactions, and URLs represent shareable navigation.
- **No direct Runner connections**: Clients reach devices, PTYs, browsers, and git diffs strictly through `apps/server` routes (`apps/server/src/routes/bootstrap.ts`, `conversations.ts`, `todos.ts`, `oar-streams.ts`, `preview.ts`, `remote.ts`).

## Web Client (`apps/web`)

- **Design system**: `apps/web/DESIGN.md` with contextual rule lookup via `scripts/gates/design-rules-for.mjs`.
- **Stream selection & rendering**: `apps/web/src/kept-range.ts` preserves selections across virtualized scrolls while `apps/web/src/selection-highlight.ts` paints highlights separately.
- **Live Mermaid diagrams**: `apps/web/src/detail/mermaid-block.tsx` lazy-loads `pele/lazy` and renders diagrams using `--pele-*` theme variables.
- **Safe reload on deploy**: `apps/web/src/stale-build-reload.ts` detects new server builds and holds reloads during active uploads or unsaved form edits.
- **Performance ratchets**: `apps/web/perf/BUDGETS.md` and `scripts/gates/perf-budget-ratchet.mjs` guard bundle and smoothness budgets.

## Native Client (`apps/nsh`)

- **Architecture**: Rust host crate (`apps/nsh/native`) paired with reactive TSX views (`apps/nsh/App.tsx`, `apps/nsh/src/api/`, `apps/nsh/src/lib/`, `apps/nsh/src/store/`).
- **This Computer (`apps/nsh/src/api/this-computer.ts`)**: Starts and stops the local embedded server or local Runner when `runsTasksHere` is enabled; quit and sign-out clean it up.
- **Host migration (`apps/server/src/services/system/host-migration.ts`, `apps/nsh/src/lib/machine-handoff.ts`)**: Lets users start locally on their desktop and move their data and Runner enrollment to an always-on server later.
- **Self-updater (`apps/nsh/src/lib/app-update.ts`, `apps/nsh/src/store/app-store.ts`)**: Downloads updates in the background and installs on quit unless the user clicks restart; UI never imports `nsh/updater` directly.
- **Offline cache & live link (`apps/nsh/src/lib/offline-cache.ts`, `apps/nsh/src/lib/live-link.ts`)**: Recovers gracefully from network blips and avoids hammering offline servers.
- **Deep links & voice**: `apps/nsh/src/lib/deep-link.ts` handles OAuth callbacks, enrollments, and task routes; `apps/nsh/src/lib/voice-input.ts` wires native dictation.

## Remote Access Transports

| Mode | Path | Auth Mechanism |
|---|---|---|
| Direct loopback | `http://127.0.0.1:8787` | Owner-uid loopback rules (`SECURITY.md`; disabled when `CAIRN_REQUIRE_TOKEN=1`) |
| Tailscale private tailnet | `tailscale serve` / Unix socket | Verified `Tailscale-User-Login` + `tailscale whois` + CSRF check |
| Zero-LAN WebRTC | `apps/server/src/routes/remote.ts` | HMAC-authenticated signaling room + DTLS DataChannel encryption |
| Reverse proxy / HTTPS | `infra/compose/Caddyfile` | Owner password session, one-time pairing code, or Bearer token |

## Related Decisions

- [ADR-0006: Native nsh Client & Local-First Host Architecture](/docs/adr/0006-native-nsh-client-and-local-first-host/)
- [01. System Overview & Deployment Topology](/docs/architecture/01-system-overview/)
- [Tailscale mobile deployment guide](https://github.com/cairn-workspace/cairn/blob/main/docs/deploy/tailscale-mobile.md)
