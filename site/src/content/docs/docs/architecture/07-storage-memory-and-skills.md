---
title: "07. Storage, Memory, AutoDream & Skills"
description: "Cairn stores structured control-plane state in a single SQLite database managed by Drizzle, pairs it with plain-file markdown Memory that agents can inspect..."
---

Cairn stores structured control-plane state in a single SQLite database managed by Drizzle, pairs it with plain-file markdown Memory that agents can inspect and consolidate, and synchronizes Skills and MCP servers across all connected Runners.

## Storage Layers

```mermaid
erDiagram
  TEAM ||--o{ PROJECT : owns
  TEAM ||--o{ MACHINE : enrolls
  TEAM ||--o{ MEMORY_ENTRY : retains
  PROJECT ||--o{ TODO : contains
  TODO ||--o{ BUILD : tracks
  BUILD ||--o{ SESSION : executes
  SESSION ||--o{ STREAM_RECORD : emits
  TEAM ||--o{ MCP_CONNECTOR : registers
```

| Schema Module (`apps/server/src/db/schema/`) | Domain Tables |
|---|---|
| `core.ts` | Teams, users, projects, routing rules, settings |
| `builds.ts` | Todos, builds, run history triggers |
| `chief.ts` | Coordinator conversations, turns, questions, wakes |
| `streams.ts` | OAR sessions, stream records, follow-ups, transcripts |
| `machines.ts` | Registered Runners, capabilities, credentials, paired devices |
| `provider-state.ts` | Providers, accounts, subscription models, token usage |
| `memory.ts` | Memory metadata, corrections, reflexion records |
| `integrations.ts` | GitHub connections, MCP connectors, secrets, IM bindings |
| `helpers.ts` | Depth-1 helper session state and queueing |
| `notifications.ts` | Notifications, web push subscriptions, delivery tracking |

Key database invariants:
- Schema changes ship exclusively as immutable Drizzle migrations in `apps/server/drizzle/` verified by `scripts/gates/drizzle-drift-gate.mjs` and `scripts/gates/migration-main-gate.mjs`.
- `OarSessionKind` and `OarSessionStatus` are guarded inside SQLite by triggers (`apps/server/drizzle/0352_session_enum_guard.sql`); extending the TypeScript enum requires updating the triggers in a new migration.
- `apps/server/src/db/owner-where.ts` enforces team/owner scoping on queries.

## Memory & AutoDream Pipeline

```mermaid
flowchart LR
  Correction["Owner Correction / Failed Run"] --> Write["memory-files.ts / memory-tools-vnext.ts"]
  Write --> Layout["memory-file-layout.ts (shared markers & regexes)"]
  Write --> Cap["Index Rotation (200 lines / 25 KB; topic files 64 KB)"]
  Write --> Fts["cjk-fts5.ts (CJK-aware FTS5 index)"]
  Layout --> Conflict["memory-conflict.ts (supersede stale bullets)"]
  Layout --> Dream["memory-autodream.ts / memory-autodream-consolidate.ts"]
  Dream --> Recall["memory-recall.ts (inject into next relevant turn)"]
  Correction --> Reflexion["reflexion.ts (lessons into next retry)"]
```

- **Shared layout SSOT (`apps/server/src/services/memory/memory-file-layout.ts`)**: Holds `STALE_MEMORY_MARKER_RE`, `STRIKETHROUGH_BULLET_RE`, `TRAILING_PUNCT_RE`, and line-hash helpers so `memory-conflict.ts` and `memory-autodream-consolidate.ts` never disagree on which bullets are superseded.
- **Lossless retrieval**: `memory_search` obeys the 8 KB MCP gate with byte/line cursors, supported by `apps/server/src/services/memory/cjk-fts5.ts` for Chinese and English queries.
- **Atomic writes & index protection**: `memory_write` uses atomic `append`/`patch` and rotates indexes while preserving protected owner lines.
- **Subdirectory lazy loading**: `apps/server/src/services/memory/subdir-agents-lazyload.ts` surfaces scoped `AGENTS.md` instructions only when work touches those directories.

## Skills & MCP Synchronization

- **Skills (`apps/server/src/services/integrations/skills.ts`, `skills-sync.ts`, `skills-discovery.ts`, `skills-home.ts`, `skills-integrity.ts`)**: Skills live as folders containing `SKILL.md` under `$CAIRN_HOME/skills` (never mutating shared `~/.agents/skills` or `~/.claude/skills`). Connected Runners report local skills read-only so the server merges one catalog across machines.
- **Daemon sync (`apps/daemon/src/skills-mcp-sync.ts`, `apps/daemon/src/skills-mcp-sync/`)**: Converges skills, MCP server configs, and instructions onto every supported harness (`fs-and-hash.ts`, `skills-directory.ts`, `mcp-and-converge.ts`, `instructions-and-cleanup.ts`).
- **Global MCP connectors**: `mcp_connector` rows are owner-managed (`mcp-servers.ts`, `mcp-servers-crud.ts`, `mcp-servers-oauth.ts`, `mcp-local.ts`). Sync never inserts rows automatically; stdio connection health derives strictly from Runner `machineAvailability` reports.

## Related Decisions

- [ADR-0003: SQLite WAL Single Control-Plane Database](/docs/adr/0003-sqlite-wal-single-control-plane/)
- [ADR-0005: @cairn/shared as the Single Source of Truth](/docs/adr/0005-shared-single-source-of-truth/)
- [Database backup runbook](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/database-backup.md)
