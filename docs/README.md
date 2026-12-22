# Cairn documentation

This tree is intentionally small. It documents the current system for users and maintainers.

## Users

- `getting-started.md` — install and first run
- `configuration.md` — supported configuration
- `privacy.md` — data/privacy behavior
- `third-party-notices.md` — required notices
- `deploy/self-hosted-vps.md` — self-hosted VPS deployment
- `deploy/tailscale-mobile.md` — Tailscale mobile access

## Maintainers

- `ops/landing.md` — how code safely enters `main`
- `ops/production-checks.md` — production verification after landing
- `ops/database-backup.md` — backup and restore
- `ops/desktop-signing.md` — desktop signing key recovery
- `ops/nsh-macos-install.md` — native macOS app installation (ad-hoc signed)
- `ops/nsh-windows-install.md` — native Windows app installation (unsigned / SmartScreen)
- `security/agent-isolation.md` — agent isolation and prompt-injection threat model
- `tla/README.md` — TLA+ formal verification models (`runtime/`, `merge-gate/`, `step-claim/`)

## Architecture documentation

Architecture rules live next to the code they govern and are loaded automatically:

- `../AGENTS.md` — system shape and the repository ownership map
- `../apps/server/AGENTS.md` — control plane invariants (data, tasks, channels, MCP)
- `../apps/daemon/AGENTS.md` — runner invariants (machines, runtimes, accounts)
- `../apps/web/AGENTS.md` + `../apps/web/DESIGN.md` — UI architecture and design
- `../apps/nsh/AGENTS.md` — native macOS client rules
- `../infra/systemd/AGENTS.md` — host systemd unit rules

## Writing rule

Write living docs in English. Delete or update a document in the same change that makes it stale. Every document under `docs/` must be linked from this index or an `AGENTS.md`.
