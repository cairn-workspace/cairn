---
title: "ADR-0003: SQLite WAL Single Control-Plane Database"
description: "Cairn is a single-tenant personal assistant that runs locally inside a desktop app or on one self-hosted Linux host. Requiring operators to provision and adm..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [07. Storage, Memory, AutoDream & Skills](/docs/architecture/07-storage-memory-and-skills/)

## Context

Cairn is a single-tenant personal assistant that runs locally inside a desktop app or on one self-hosted Linux host. Requiring operators to provision and administer an external PostgreSQL and Redis cluster increases installation friction and failure modes without proportional benefit.

## Decision

Use a single SQLite database in WAL mode managed by Drizzle ORM inside `apps/server` (`apps/server/src/db/client.ts`, `apps/server/src/db/schema/`), paired with atomic markdown files for human-inspectable Memory and Skills.

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| SQLite (WAL) + Drizzle | Zero external infra; embeds directly in desktop app; atomic `sqlite3 .backup` and optional Litestream replication | Single-writer control plane | **Chosen** |
| PostgreSQL + Redis | Multi-node horizontal write scale | Heavy install footprint for single-owner desktop/homelab product | Rejected |

## Consequences

- Desktop installs (`apps/nsh`, `apps/tauri`) and Docker self-hosting (`infra/compose/docker-compose.yml`) share one identical database engine and migration history (`apps/server/drizzle/`).
- Enum invariants (`OarSessionKind`, `OarSessionStatus`) are guarded directly inside SQLite triggers (`apps/server/drizzle/0352_session_enum_guard.sql`).
- Off-site durability uses `scripts/ops/deploy/backup-server-db.sh` and optional Litestream (`infra/docker/litestream-config.mjs`).

## Verification

- `scripts/gates/drizzle-drift-gate.mjs` and `scripts/gates/migration-main-gate.mjs` block unmigrated schema drift.
- `infra/systemd/cairn-restore-drill.service` runs restore verification drills.
