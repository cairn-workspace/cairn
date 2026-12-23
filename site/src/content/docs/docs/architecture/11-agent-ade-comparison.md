---
title: "11. Agent ADE Architecture Comparison"
description: "This guide compares Cairn against modern Agentic Development Environments (ADEs) — T3 Code, Amp Spaces, Conductor, Vibe Kanban, and Crystal / Nimbalyst — at..."
---

This guide compares **Cairn** against modern **Agentic Development Environments (ADEs)** — **T3 Code**, **Amp Spaces**, **Conductor**, **Vibe Kanban**, and **Crystal / Nimbalyst** — at the architecture layer rather than raw terminal CLIs.

## Where Cairn sits in the ADE landscape

Most ADEs solve parallel coding-agent execution by wrapping CLI sessions in worktrees or cloud threads. They diverge on **who owns orchestration**, **where execution runs**, **how humans approve irreversible changes**, and **who keeps state and billing**.

```mermaid
flowchart TD
  A1["T3 Code / Conductor / Vibe Kanban / Nimbalyst"] --> A2["Direct thread, workspace, or editor UI"]
  A2 --> A3["One local workstation"]

  B1["Cairn"] --> B2["Coordinator + commit-bound merge gate"]
  B2 --> B3["Multi-machine outbound Runners"]

  C1["Amp Spaces"] --> C2["Shared Spaces & Slack @Amp"]
  C2 --> C3["Hosted cloud threads"]
```

## Architecture matrix

| Dimension | Cairn | T3 Code | Amp Spaces | Conductor | Vibe Kanban | Crystal / Nimbalyst |
|---|---|---|---|---|---|---|
| **Primary paradigm** | Resident Coordinator + background task fleet | Ultra-fast direct thread control plane | Multiplayer team spaces & goals | Parallel desktop/cloud workspaces | Kanban board over CLI sessions | Multi-editor desktop canvas |
| **Target operator** | Solo developer (single-tenant) | Solo developer | Engineering teams | Solo or small-team Mac users | Solo developer | Solo developer |
| **Project status & license** | Active, Apache-2.0 | Active, MIT | Active, commercial | Active, commercial | Sunsetting (per repo README, Nov 2026) | Crystal deprecated Feb 2026; replaced by Nimbalyst |
| **Execution topology** | Single SQLite control plane (`apps/server`) + outbound-only Runners (`apps/daemon`) across Mac, Linux, and Windows | Local machine CLIs + optional T3 Connect | Hosted cloud / orb workspace threads | Local Mac / cloud workspace | Local `npx` host | Local-first workspace |
| **Agent / harness layer** | Single seam (`packages/oar-runtime`) wrapping built-in `pi`, Claude Code, Codex, and ACP harnesses | Drives installed agent CLIs directly per thread | Amp runtime & managed models | Claude Code, Codex, Cursor, OpenCode | 10+ CLI harnesses | Worktree-isolated agent sessions |
| **Workspace isolation** | Git worktrees + CoW / dependency reuse | Per-thread workspace | Managed workspace threads | Per-workspace git branches | Per-task branch + dev server | Per-session git worktree |
| **Merge & safety gate** | Commit-bound merge confirmation card (`apps/server/src/services/tasks/task-ship.ts`), CI/receipt checks, no auto-ship | Interactive thread diff / PR actions | Shared team review in Spaces | Inline diff viewer & PR checks | Inline diff comments & preview | Interactive editor streaming |
| **Long-term memory** | Persistent memory + AutoDream consolidation + Skills/MCP sync | Thread-scoped context | Workspace-level instructions | Workspace context | Board task history | Document & editor state |
| **Away-from-desk control** | Tailscale Serve, WebRTC remote, Slack/WeChat, native `apps/nsh` | Dedicated desktop, web, iOS & Android apps | Shared Slack `@Amp` channels | Desktop/cloud workspace UI | Local browser preview | Desktop canvas |
| **Billing & credentials** | $0 from Cairn; BYO subscriptions & keys encrypted locally | BYO local CLI subscriptions | Pooled team workspace billing | Commercial product + BYO agents | BYO local CLIs | Editor product model |

## Key architectural trade-offs

1. **Coordinator delegation vs direct thread steering**: T3 Code and Conductor minimize friction when you want to watch every token and switch models inside a single thread. Cairn puts a Coordinator (`apps/server/src/services/coordinator/`) in front of isolated task worktrees so you delegate goals, run parallel investigations, and review consolidated decisions instead of babysitting each terminal.
2. **Multi-machine outbound Runners vs single-host ADEs**: Crystal/Nimbalyst and Vibe Kanban center on one workstation. Cairn separates coordination (`apps/server`) from execution (`apps/daemon`) over outbound-only WebSockets (`packages/shared/src/protocol/machine-wire.ts`), allowing a laptop, an always-on Mac mini, and Linux VPS nodes to cooperate without exposing inbound ports.
3. **Single-tenant ownership vs team Spaces**: Amp Spaces optimizes for teammates watching the same live threads and sharing billing. Cairn intentionally stays single-tenant with local SQLite (`apps/server/src/db/client.ts`) and encrypted secrets so source code, memory, and subscriptions never enter a shared multi-tenant backend.
4. **Commit-bound merge gates vs interactive diffing**: Conductor and Nimbalyst shine for hands-on, real-time code and document editing. Cairn optimizes for asynchronous verification: tasks produce receipts and diffs, and merging is bound to the exact reviewed commit SHA so newer commits invalidate stale approval cards.

## When another ADE fits better

- **Choose T3 Code** if you want native iOS/Android apps and a minimal-latency UI to steer coding CLIs directly per thread.
- **Choose Amp Spaces** if multiple engineers need shared live threads, team Slack `@Amp` rooms, and unified workspace billing.
- **Choose Conductor** if your daily flow relies on Cursor or OpenCode inside a polished commercial Mac workspace with inline diff/PR review.
- **Choose Nimbalyst (Crystal's successor)** if you prefer hands-on editing across Monaco code, Markdown, spreadsheets, and Excalidraw in one canvas.
- **Choose Cairn** if you want Apache-2.0 ownership, a Coordinator with persistent cross-task memory, multi-machine outbound Runners across macOS/Linux/Windows, BYO subscriptions, and commit-bound remote approvals over Tailscale or chat apps.

## Detailed product guides

- [Cairn vs Amp Spaces](/guides/cairn-vs-amp-spaces/)
- [Cairn vs T3 Code](/guides/cairn-vs-t3-code/)
- [Cairn vs Conductor](/guides/cairn-vs-conductor/)
- [Cairn vs Vibe Kanban](/guides/cairn-vs-vibe-kanban/)
- [Cairn vs Crystal (Nimbalyst)](/guides/cairn-vs-crystal/)

## Related decisions

- [06. Models, Accounts, Quota & Routing](/docs/architecture/06-models-accounts-and-routing/)
- [ADR-0001: Stay on Git Worktrees + CoW Instead of LayerFS](/docs/adr/0001-git-worktree-and-cow-over-layerfs/)
- [ADR-0002: Isolate @botiverse/oar Behind One Runtime Seam](/docs/adr/0002-single-oar-runtime-boundary/)
- [ADR-0004: Outbound-Only Runner WebSocket Protocol](/docs/adr/0004-outbound-only-runner-websocket/)
- [ADR-0007: Commit-Bound Merge Confirmation Card Over Auto-Ship](/docs/adr/0007-confirmed-merge-card-over-auto-ship/)
