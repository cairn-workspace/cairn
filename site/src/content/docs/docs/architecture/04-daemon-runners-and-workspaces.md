---
title: "04. Daemon Runners & Worktree Workspaces"
description: "Every machine where agents execute code runs apps/daemon (cairn-runner). Runners never accept inbound connections from the control plane; they dial out to ap..."
---

Every machine where agents execute code runs `apps/daemon` (`cairn-runner`). Runners never accept inbound connections from the control plane; they dial out to `apps/server`, authenticate with scoped machine credentials, isolate each task in its own git worktree, and reclaim disk automatically when tasks finish.

## Runner Architecture & Workspace Flow

```mermaid
flowchart TD
  S["Control Plane (apps/server)"]
  Wake["machine-wake-hub"] -->|"WSS outbound link"| Client["machine-client.ts"]
  Enroll["machine-enroll.ts / machine-credential.ts"] --> Client
  Client --> OarRunner["machine-oar-runner.ts"]
  OarRunner --> Prepare["workspace/prepare.ts"]
  Prepare --> Deps["workspace-deps-template.ts (CoW / template reuse)"]
  Prepare --> Ports["workspace-port-allocator.ts"]
  Prepare --> Hooks["workspace-hooks.ts / workspace-include.ts"]
  OarRunner --> Disk["workspace-disk.ts & workspace/reclaim.ts"]
  OarRunner --> Sync["skills-mcp-sync.ts"]
  OarRunner --> Receipt["oar-git-receipt.ts"]
```

## Enrollment & Presence Lifecycle

1. **Enrollment**: `apps/daemon/src/machine-enroll.ts` exchanges an enrollment token for a persistent machine credential validated by `apps/server/src/routes/machine-auth.ts` and `apps/server/src/services/machines/machine-credential.ts`.
2. **Outbound Wake Link**: `apps/daemon/src/machine-client.ts` maintains an authenticated outbound channel to `apps/server/src/services/machines/machine-wake-hub.ts` and `apps/server/src/routes/machine-presence.ts`.
3. **Callbacks**: Task results, tool outputs, and stream chunks return via `apps/server/src/routes/machine-callbacks.ts` using typed schemas in `packages/shared/src/protocol/machine-wire.ts`.
4. **Revocation**: `apps/server/src/services/machines/machine-revoke.ts` immediately invalidates a machine's credential and cuts off new dispatches.

## Workspace Isolation & CoW Strategy

Every run gets an isolated directory under `<CAIRN_HOME>/workspaces/<conversationId>`:

- **Creation (`apps/daemon/src/workspace/prepare.ts`, `apps/daemon/src/workspace/paths.ts`)**: Provisions a dedicated git branch and worktree from the cached repository base without modifying the user's primary checkout.
- **Fast dependency reuse (`apps/daemon/src/workspace-deps-template.ts`)**: Avoids copying gigabytes of `node_modules` by leveraging copy-on-write (CoW) cloning and reusable template caches where the host filesystem supports it.
- **Port isolation (`apps/daemon/src/workspace-port-allocator.ts`)**: Allocates non-overlapping ephemeral ports per task workspace so concurrent agents running dev servers never collide.
- **Project setup & hooks (`apps/daemon/src/workspace/setup-env.ts`, `apps/daemon/src/workspace-hooks.ts`, `apps/daemon/src/workspace-include.ts`)**: Copies allowlisted local files (such as env templates) and runs configured setup hooks predictably.
- **Disk monitoring & reclamation (`apps/daemon/src/workspace-disk.ts`, `apps/daemon/src/workspace/reclaim.ts`, `apps/server/src/services/machines/machine-workspaces.ts`)**: Reports disk pressure to clients and automatically reclaims worktrees whose tasks are in `ENDED_PHASES` (`done`, `stopped`, `closed`) and whose OAR sessions are terminal, strictly excluding active or waiting sibling sessions.

## Runner Operations & Self-Update

- **Service supervision**: `apps/daemon/src/supervisor.ts`, `apps/daemon/src/runner-service.ts`, macOS launchd (`infra/launchd/com.xiechimon.cairn-daemon.plist.template`), and `apps/daemon/src/runner-launch-agent.ts`.
- **Self-update**: `apps/daemon/src/self-update.ts` (`archive.ts`, `install.ts`, `state.ts`) plus `self-update-bootstrap.ts` and `self-update-shim.ts`.
- **Sleep prevention**: `apps/daemon/src/task-sleep-prevention.ts` keeps laptops awake while active worker tasks run.
- **Diagnostics**: `cairn-runner doctor` (`apps/daemon/src/doctor.ts`) verifies runtime availability, git health, disk headroom, and server reachability.

## Related Decisions

- [ADR-0001: Stay on Git Worktrees + CoW Instead of LayerFS](/docs/adr/0001-git-worktree-and-cow-over-layerfs/)
- [ADR-0004: Outbound-Only Runner WebSocket Protocol](/docs/adr/0004-outbound-only-runner-websocket/)
- [05. OAR Runtime & Harness Boundary](/docs/architecture/05-oar-runtime-and-harnesses/)
