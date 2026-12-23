---
title: "ADR-0006: Native nsh Client & Local-First Host Architecture"
description: "Cairn started with a React SPA (apps/web) wrapped in Tauri (apps/tauri). For daily desktop use on macOS and Windows, users benefit from faster native startup..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [09. Clients, Realtime Sync & Local-First Experience](/docs/architecture/09-clients-realtime-and-local-first/)

## Context

Cairn started with a React SPA (`apps/web`) wrapped in Tauri (`apps/tauri`). For daily desktop use on macOS and Windows, users benefit from faster native startup, menu-bar status, smoother animations, native self-updates, and starting immediately on their own computer with an optional later move to a remote server.

## Decision

Build `apps/nsh` as a native Rust + TSX desktop client (`apps/nsh/native`, `apps/nsh/App.tsx`) alongside `apps/web`, with `apps/nsh/src/api/this-computer.ts` managing the embedded local host or local Runner and `apps/nsh/src/lib/app-update.ts` handling background self-updates. Both clients consume the exact same `apps/server` API.

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Native `apps/nsh` + shared `apps/web` API | Crisp native performance, tray integration, local-first onboarding, zero backend fork | Maintain two thin UI shells over one API | **Chosen** |
| WebView-only (`apps/tauri`) | Single UI codebase | Slower cold start and less native desktop polish | Retained as companion shell |

## Consequences

- Business logic and state truth stay strictly inside `apps/server` and `packages/shared`, never duplicated inside `apps/nsh`.
- Host migration (`apps/server/src/services/system/host-migration.ts`) lets users move seamlessly from local desktop mode to an always-on server.
- UI code in `apps/nsh` never imports `nsh/updater` directly; state flows through `apps/nsh/src/store/app-store.ts`.

## Verification

- CI job `native-client` runs `nsh check` and every `apps/nsh/*.test.tsx` headless on Linux.
- `scripts/gates/nsh-surface-gate.test.mjs` guards native surface consistency.
