# Cairn documentation

This tree is intentionally small. It documents the current system for users and maintainers.

## Users

- `getting-started.md` — install and first run
- `configuration.md` — supported configuration
- `privacy.md` — data/privacy behavior
- `third-party-notices.md` — required notices
- `deploy/self-hosted-vps.md` — self-hosted VPS deployment
- `deploy/nat-vps.md` — NAT VPS deployment (shared IPv4, high ports, Cloudflare DNS-01)
- `deploy/nat-vps-relay.md` — NAT VPS transparent relay (frp TLS + SSH-R, zero data stored on VPS)
- `deploy/tailscale-mobile.md` — Tailscale mobile access
- `deploy/webhook-ingress.md` — scoped public webhook ingress (`/api/webhook/*`)
- `remote-access-tunnels.md` — E2EE Relay (Noise_NK), SSH tunnel URI, and multi-transport failover

## Maintainers

- `ops/landing.md` — how code safely enters `main`
- `ops/verification-3-layer.md` — 3-layer verification loop (TLA+, red-first gates, CLI-only backend & native `apps/nsh` acceptance)
- `ops/production-checks.md` — production verification after landing
- `ops/database-backup.md` — backup and restore
- `ops/desktop-signing.md` — desktop signing key recovery
- `ops/nsh-macos-install.md` — native macOS app installation (ad-hoc signed)
- `ops/nsh-windows-install.md` — native Windows app installation (unsigned / SmartScreen)
- `security/agent-isolation.md` — agent isolation and prompt-injection threat model
- `tla/README.md` — TLA+ formal verification models (`runtime/`, `merge-gate/`, `step-claim/`)
- `../eval/README.md` — evaluation suites and unified `cairn eval` entrypoint

## Design

- `reply-ui-vs-html.md` — when a reply uses components and when it becomes an HTML page

## Architecture documentation

Start with [`../ARCHITECTURE.md`](../ARCHITECTURE.md) for the 5-minute bird's-eye view and monorepo codemap.

### Deep dives (`architecture/`)

- `architecture/01-system-overview.md` — C4 context, container architecture, and deployment modes
- `architecture/02-coordinator-and-tasks.md` — Coordinator, task lifecycle (`Todo.phase`), and helper orchestration
- `architecture/03-merge-queue-and-delivery.md` — commit-bound merge cards, `GitReceipt`, and merge queue
- `architecture/04-daemon-runners-and-workspaces.md` — outbound-only Runners, worktrees, CoW, and reclaim
- `architecture/05-oar-runtime-and-harnesses.md` — `@cairn/oar-runtime` seam, ACP, and 8 KB MCP gate
- `architecture/06-models-accounts-and-routing.md` — `subscriptionModels`, eligibility gate, and quota parking
- `architecture/07-storage-memory-and-skills.md` — SQLite schema domains, Memory/AutoDream, and Skills/MCP sync
- `architecture/08-integrations-channels-and-computer-use.md` — GitHub, MCP/Composio, IM, schedules, browser/CUA/PTY
- `architecture/09-clients-realtime-and-local-first.md` — Web SPA, native `nsh` client, realtime, and remote access
- `architecture/10-security-verification-and-operations.md` — trust boundaries, TLA+, CI ratchets, backups, and deploy
- `architecture/11-agent-ade-comparison.md` — architecture comparison vs T3 Code, Amp Spaces, Conductor, Vibe Kanban, and Crystal / Nimbalyst
- `architecture/12-protocol-contracts-and-schemas.md` — REST domains, SSE channels, `x-cairn-*` headers, error codes, and performance budgets
- `architecture/13-failure-modes-and-fmea.md` — 14-row FMEA matrix, containment loop, runbooks, and TLA+ guardrails
- `architecture/14-domain-events-and-state-catalog.md` — `Todo.phase`, `OarSessionStatus` semantic groups, secondary enums, and SSE event catalog
- `architecture/15-contributor-engineering-guide.md` — local setup, test taxonomy, CI gate/ratchet catalog, landing, and post-deploy checks
- `architecture/16-agent-settings-control-plane.md` — `CAIRN_API_OPS` `agentPolicy` SSOT, 4 permission groups, 3-tier risk isolation, and Prompt-Cache-safe runtime context

### Architecture Decision Records (`adr/`)

- `adr/0001-git-worktree-and-cow-over-layerfs.md` — stay on git worktrees + CoW instead of LayerFS
- `adr/0002-single-oar-runtime-boundary.md` — isolate `@botiverse/oar` behind one runtime seam
- `adr/0003-sqlite-wal-single-control-plane.md` — SQLite WAL single control-plane database
- `adr/0004-outbound-only-runner-websocket.md` — outbound-only Runner WebSocket protocol
- `adr/0005-shared-single-source-of-truth.md` — `@cairn/shared` as the single source of truth
- `adr/0006-native-nsh-client-and-local-first-host.md` — native `nsh` client and local-first host
- `adr/0007-confirmed-merge-card-over-auto-ship.md` — commit-bound merge confirmation card over auto-ship
- `adr/0008-formal-tla-and-ratchet-ci-gates.md` — TLA+ models and ratchet CI gates
- `adr/0009-p2p-udp-hole-punching-with-443-relay-fallback.md` — P2P UDP hole-punching (`iroh` vs WebRTC ICE) with sub-second 443 WSS E2EE relay fallback

### Local module rules

Architecture rules live next to the code they govern and are loaded automatically:

- `../AGENTS.md` — system shape and the repository ownership map
- `../apps/server/AGENTS.md` — control plane invariants (data, tasks, channels, MCP)
- `../apps/daemon/AGENTS.md` — runner invariants (machines, runtimes, accounts)
- `../apps/nsh/AGENTS.md` — native client architecture and guidelines
- `../infra/systemd/AGENTS.md` — host systemd unit rules

## Writing rule

Write living docs in English. Delete or update a document in the same change that makes it stale. Every document under `docs/` must be linked from this index or an `AGENTS.md`.
