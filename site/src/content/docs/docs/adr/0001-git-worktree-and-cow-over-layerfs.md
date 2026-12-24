---
title: "ADR-0001: Stay on Git Worktrees + CoW Instead of LayerFS"
description: "Running dozens of concurrent coding-agent sessions on one or more Runners requires isolated working directories and fast dependency installation. A proposed..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [04. Daemon Runners & Worktree Workspaces](/docs/architecture/04-daemon-runners-and-workspaces/)

## Context

Running dozens of concurrent coding-agent sessions on one or more Runners requires isolated working directories and fast dependency installation. A proposed alternative introduced a new `WorkspaceProvider` abstraction with a `LayerFSProvider` implementation alongside git worktrees.

## Decision

Keep **git worktrees + filesystem copy-on-write (CoW) / dependency template reuse** (`apps/daemon/src/workspace/prepare.ts`, `apps/daemon/src/workspace-deps-template.ts`) as Cairn's single workspace isolation path. Do not introduce a `LayerFSProvider` abstraction or dual workspace backends at this stage.

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Git worktree + CoW / template cache | Native to macOS, Linux, and Windows; zero FUSE/kernel dependency; directly readable by Claude Code, Codex, and editors | Requires careful disk reclamation and dependency template reuse | **Chosen** |
| `LayerFSProvider` behind dual interface | Snapshot branching semantics | Adds kernel/daemon surface, cross-OS fragility, and two code paths to test and maintain | Rejected |
| Per-task Docker container | Strong process isolation | Hurts cold-start latency, density, local credentials, and macOS/Windows UX | Rejected |

## Consequences

- Every task run owns a standard local git worktree under `<CAIRN_HOME>/workspaces/<conversationId>` plus an allocated port range (`apps/daemon/src/workspace-port-allocator.ts`).
- Disk pressure is managed automatically via `apps/daemon/src/workspace/reclaim.ts` and `apps/server/src/services/machines/machine-workspaces.ts` using `isEndedPhase`.
- Revisit only if cross-machine shared writable filesystems become a verified bottleneck beyond CoW + Runner affinity.

## Verification

- `apps/server/test/machine-workspaces.test.ts` guards workspace reclamation boundaries.
- `docs/tla/runtime/ProjectWorktreePlacement.tla` models worktree placement invariants.
