# Cairn documentation

This tree is intentionally small. It documents the current system for users and maintainers.

## Users

- `getting-started.md` — install and first run
- `configuration.md` — supported configuration
- `privacy.md` — data/privacy behavior
- `third-party-notices.md` — required notices
- `deploy/` — deployment modes (VPS, Tailscale)

## Maintainers

- `ops/landing.md` — how code safely enters `main`
- `ops/production-checks.md` — production verification after landing
- `ops/database-backup.md` — backup and restore
- `ops/desktop-signing.md` — desktop signing key recovery
- `security/agent-isolation.md` — agent isolation and prompt-injection threat model
- `oar-vnext.md` — the active orchestration migration plan; delete sections as they land
- `design/hierarchical-workers-2026-12-12.md` — hierarchical workers design (queue, stall detection, ACP)
- `tla/README.md` — TLA+ formal verification models (`runtime/`, `merge-gate/`, `step-claim/`)

## Architecture documentation

Architecture rules live next to the code they govern and are loaded automatically:

- `../AGENTS.md` — system shape and the repository ownership map
- `../apps/server/AGENTS.md` — data, tasks, channels, MCP
- `../apps/daemon/AGENTS.md` — machines, runtimes
- `../apps/web/AGENTS.md` + `../apps/web/DESIGN.md` — UI architecture and design

## Writing rule

Write living docs in English. Delete or update a document in the same change that makes it stale; do not add historical reports, generated inventories, or status snapshots here. Every document must be reachable from this index, the root README, or an `AGENTS.md`; anything unreachable gets deleted.
