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

## Detached Local Desktop-Host Lifecycle

When `Cairn.app` runs a local `desktop-host`, its lifecycle is decoupled from the desktop UI process so closing, restarting, or upgrading the app never interrupts in-flight coordinator turns, worker sessions, or computer calls (formally modeled in `docs/tla/runtime/LocalDesktopHostLifecycle.tla`):

- **Zero-cooldown drain status**: `GET /api/server/drain-status` returns exact integer counts `{ coordinatorTurns, workerSessions, computerCalls, total }` without the 5-minute `QUIET_AFTER_ACTIVITY_MS` cooldown used by `GET /api/server/version`.
- **Combined in-flight accounting**: `desktop-host` sums `localServerInFlight` (from `/api/server/drain-status`) and `runnerInFlight` (reported by the local runner over Node IPC `{ type: 'in_flight', count }`, with an atomic `runner-drain-status.json` fallback), covering both bundled-server and remote-runner modes.
- **Drain vs. immediate idle exit**: On parent UI exit, `desktop-host` shuts down immediately when `total === 0`, or transitions to `parent_exited_draining` when `total > 0` and exits cleanly as soon as active work reaches `0` unless a client reattaches via `POST /host/attach`.
- **Explicit stop**: `stopThisComputer()` remains an explicit shutdown path independent of parent-exit draining.

## Related Decisions

- [05. OAR Runtime & Harness Boundary](/docs/architecture/05-oar-runtime-and-harnesses/)
- [17. Session Continuity, Context Lifecycle & Handoff](/docs/architecture/17-session-continuity-and-context-lifecycle/)
