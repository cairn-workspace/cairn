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

1. **Enrollment**: `apps/daemon/src/machine-enroll.ts` exchanges an enrollment token for a persistent machine credential validated by `apps/server/src/routes/machine-auth.ts` and `apps/server/src/machines/machine-credential.ts`.
2. **Outbound Wake Link**: `apps/daemon/src/machine-client.ts` maintains an authenticated outbound channel to `apps/server/src/machines/machine-wake-hub.ts` and `apps/server/src/routes/machine-presence.ts`.
3. **Callbacks**: Task results, tool outputs, and stream chunks return via `apps/server/src/routes/machine-callbacks.ts` using typed schemas in `packages/shared/src/protocol/machine-wire.ts`.
4. **Revocation**: `apps/server/src/machines/machine-revoke.ts` immediately invalidates a machine's credential and cuts off new dispatches.

## Workspace Isolation & CoW Strategy

Every run gets an isolated directory under `<CAIRN_HOME>/workspaces/<conversationId>`:

- **Creation (`apps/daemon/src/workspace/prepare.ts`, `apps/daemon/src/workspace/paths.ts`)**: Provisions a dedicated git branch and worktree from the cached repository base without modifying the user's primary checkout.
- **Fast dependency reuse (`apps/daemon/src/workspace-deps-template.ts`)**: Avoids copying gigabytes of `node_modules` by leveraging copy-on-write (CoW) cloning and reusable template caches where the host filesystem supports it.
- **Port isolation (`apps/daemon/src/workspace-port-allocator.ts`)**: Allocates non-overlapping ephemeral ports per task workspace so concurrent agents running dev servers never collide.
- **Project setup & hooks (`apps/daemon/src/workspace/setup-env.ts`, `apps/daemon/src/workspace-hooks.ts`, `apps/daemon/src/workspace-include.ts`)**: Copies allowlisted local files (such as env templates) and runs configured setup hooks predictably.
- **Session git credentials (`apps/daemon/src/workspace/git-credential.ts`, `packages/shared/src/node/git.ts`)**: A task's control-plane token is often a GitHub App installation token for one repository, so it is bound to that repository and nothing wider. Git gets it through `credential.<repo-url>.helper` entries (both `repo` and `repo.git` spellings), which reset the machine helpers only for that URL; pushes to any other repository (for example an evidence repository) use the machine's own helpers. `gh` keeps one token per host, so the session points `GH_CONFIG_DIR` at its token only when the runner has no `gh` login for that host; otherwise the session token would override the machine identity for every repository on the host. Every token carries `expiresAt` (App and OAuth user tokens), and the session refreshes it before expiry with bounded, logged backoff, before the git receipt push, and on a 401. Refresh requests live until the session is disposed, not until workspace preparation ends.
- **Disk monitoring & reclamation (`apps/daemon/src/workspace-disk.ts`, `apps/daemon/src/workspace/reclaim.ts`, `apps/server/src/machines/machine-workspaces.ts`)**: Reports disk pressure to clients and automatically reclaims worktrees whose tasks are in `ENDED_PHASES` (`done`, `stopped`, `closed`) and whose OAR sessions are terminal, strictly excluding active or waiting sibling sessions.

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

## Local Session Search Index

- **Sources & index (`apps/daemon/src/sessions/local-session-index.ts`, `local-session-sqlite.ts`)**: Opt-in `cairn session-search` and the background indexer build a local SQLite FTS index (`<runner-home>/local-sessions-index.sqlite`, WAL with `busy_timeout`) over Claude, Codex (including `.jsonl.zst`), Gemini, OpenCode (`session_v2` / `session_message` / `session_part`, falling back to `part` only when `session_part` is absent), and Antigravity conversation SQLite databases. Unchanged files and Antigravity DBs are skipped by `(mtime, size)` signature (examined Antigravity DBs, including non-indexable shells, are tracked in `local_session_db_seen`), and files that parse to no indexable session are negative-cached by `(mtime, size)` in `local_session_ignored` so empty shells are not re-parsed every pass. OpenCode's large WAL database is opened read-only directly (with snapshot-copy fallback) without copying the whole DB. Because OpenCode stores `session_v2` text parts in `session_part` (not legacy v1 `part`) and does not reliably advance `session_v2.time_updated` when messages or parts change, each pass reads lightweight `session_v2` metadata plus index-ranged per-session message/part aggregates (`COUNT(*)`, `MAX(rowid)`, `MAX(time_updated)` with `MAX(time_created)` fallback) and skips unchanged sessions via a hash of those aggregates plus title and `session_v2.time_updated` persisted in `local_session_entry_hash`. For changed sessions within the write budget it queries `session_message` (taking role from the `type` column) and reads only `text` parts (`type = 'text'` filtered in SQL when present so tool/reasoning payloads are never parsed) from `session_part` (`part` fallback), persisting tokens for non-indexable sessions too so they do not re-consume budget. Cairn-owned directories are excluded.
- **Automatic indexing on Runner connect (`apps/daemon/src/sessions/local-session-auto-index.ts`, `machine-oar-runner.ts`)**: As soon as a Runner connects and provisions against a server, `startLocalSessionAutoIndex` starts indexing in the background without any manual CLI invocation, writing the same database that `cairn session-search` queries. It binds to the runner `provisionSignal` so shutdown/drain cancels pending timers and closes the database, and `CAIRN_LOCAL_SESSION_INDEX=off` disables it.
- **CPU budget & backlog draining**: Background passes enforce one shared write budget (`maxFileUpdatesPerScan`, default 60) across both file sessions and SQLite-derived sessions combined, capping Antigravity DBs per scan (`maxAntigravityDbsPerScan`) within that budget and yielding via `setImmediate` after every written item in both loops while bounded. With `prioritizeDirtyCandidates: true` (enabled by the background auto-indexer), candidate discovery sorts dirty (new or changed) files ahead of clean files (each newest-modified first) before applying `maxFilesPerScan`, so clean recent files can never crowd older unindexed files out of the window and the full local corpus eventually drains; direct `LocalSessionIndex` callers without that flag keep the plain newest-`maxFilesPerScan` mtime window. OpenCode sessions deferred by the write budget keep their previous token so they are selected first on the next pass. Examined Antigravity DB signatures (including non-indexable shells) are recorded in `local_session_db_seen`; `seenPaths` covers deferred entries so deferred rows are never falsely deleted. `pendingBacklog()` is derived from remaining dirty files and deferred SQLite entries/DBs; idle passes back off exponentially (30s up to 5 minutes) and switch to a short busy interval while backlog remains.

## Related Decisions

- [05. OAR Runtime & Harness Boundary](/docs/architecture/05-oar-runtime-and-harnesses/)
