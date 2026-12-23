---
title: "13. Failure Modes, Recovery & FMEA Matrix"
description: "This guide catalogs Cairn's real failure modes, blast radii, automatic containment mechanisms, operator runbooks, and formal verification / CI guardrails."
---

This guide catalogs Cairn's real failure modes, blast radii, automatic containment mechanisms, operator runbooks, and formal verification / CI guardrails.

## Fault Containment Loop

```mermaid
flowchart LR
  D["Fault"] --> C["Classify"]
  C --> F["Fence (SHA / epoch)"]
  F --> R{"Recover?"}
  R -->|"Yes"| A["Retry / Park"]
  R -->|"No"| E["Escalate"]
```

## FMEA Matrix (14 Critical Failure Modes)

| Failure mode | Component | Blast radius | Detection signal | Automatic recovery | Operator runbook / action | Guardrail / TLA+ |
|---|---|---|---|---|---|---|
| Runner disconnects mid-step | `apps/daemon`, `apps/server` | Single running task | Heartbeat timeout; WS close | Marks session `parked_offline`; repairs stranded tasks via `apps/server/src/services/tasks/stranded-todo-repair.ts` | Bring Runner back online or reassign task | `docs/tla/step-claim/StepClaim.tla` (`P1`, `P2`) |
| Provider `429` / `529` / quota exhausted | Model routing | Tasks sharing exhausted account | `classifyStepFailure` returns `quota` / `capacity` (`packages/shared/src/task-failure.ts`) | Parks task silently in `rate_limited` (`apps/server/src/services/tasks/retry-parking.ts`); auto-resumes via `apps/server/src/services/coordinator/coordinator-quota-resume.ts` | Switch account or wait for quota reset window | `RETRY_STREAK_LIMIT = 3` (`packages/shared/src/task-failure.ts`) |
| Newer commit arrives after merge review | Merge gate | Single pending merge card | `head-moved` conflict code (`TASK_SHIP_CONFLICT_REASONS`) | Invalidates stale approval card (`apps/server/src/services/tasks/merge-confirm.ts`) and requires fresh review on new SHA | Re-review updated diff before approving merge | `docs/tla/merge-gate/MergeGate.tla` (`P1`, `P2`, `P4`) |
| Merge conflict or dirty worktree | `apps/daemon` git ops | Single task branch | `worktree-dirty` or conflict files in `taskMergeConflictSchema` | Runs isolated test-merge (`apps/daemon/src/workspace-test-merge.ts`) and surfaces conflict files without corrupting base branch | Resolve conflicts in task branch or discard cleanly | `apps/server/src/services/tasks/task-ship.ts` |
| Duplicate step claim or zombie worker after stop/archive | Step scheduler | Single step / Runner slot | Stale `runEpoch` (`stale_run_epoch`) | Drops late results from superseded epochs (`apps/server/src/services/oar/superseded-session.ts`) | Verify Runner restarted cleanly if zombie persists | `docs/tla/step-claim/StepClaim.tla` (`P3`–`P7`) |
| Runner disk or memory exhaustion | `apps/daemon` | New dispatches to that host | `runner_disk_low` / `runner_memory_low` from `apps/daemon/src/workspace-disk.ts` & `apps/daemon/src/memory-probe.ts` | Dispatch eligibility filter (`apps/server/src/services/tasks/dispatch-eligibility.ts`) blocks new claims on stressed host | Free disk or reclaim finished worktrees | `scripts/ops/verify/agent-passage.mjs` (`host-disk-free`) |
| OAR child crash or orphaned process tree | `apps/daemon`, `packages/oar-runtime` | Single harness session | Unexpected child exit or stop timeout | Forces tree kill (`apps/daemon/src/process-tree.ts`, `apps/server/src/services/oar/oar-stop-timeout.ts`), marks `interrupted`, rewinds cleanly | Inspect session error detail and retry task | `docs/tla/runtime/OarFollowupLifecycle.tla` |
| SSE disconnect or `globalSeq` gap | Realtime stream | Active browser/`nsh` view | `gap` event (`afterSeq`/`expectedSeq`) or `cursor_expired` | Replays durable records from nearest checkpoint (`apps/server/src/services/oar/oar-stream-store.ts`) | Automatic reconnect; refresh page if tab stayed asleep past cursor retention | `STREAM_RESTART_CLOSE_CODE = 1012` |
| Oversized MCP tool response floods context | `packages/oar-runtime` | Single agent turn context | Response exceeds `8 KB` (`DEFAULT_MAX_RESULT_BYTES`) | Replaces inline payload with preview + `resultId` (`__cairnTruncated`) for targeted `query_result` JMESPath inspection (`packages/oar-runtime/src/mcp-result-gate.ts`) | None needed; agent queries slices on demand | `packages/oar-runtime/src/mcp-result-gate.ts` |
| Git push refused or scoped key overreach | `apps/daemon` credentials | Single repo push | `push_refused` or `WORKFLOW_PUSH_REFUSAL` | Fails loudly with actionable message; never falls back to owner global key for unscoped workflow pushes (`apps/daemon/src/oar-git-credential.ts`) | Grant workflow permission or push `.github/workflows` separately | `docs/tla/runtime/StepGitKeyScope.tla` |
| SQLite WAL growth or interrupted host migration | `apps/server` | Entire control plane | High disk usage or incomplete migration state | WAL checkpointing and consistent backup script (`scripts/ops/deploy/backup-server-db.sh`); atomic switchover (`apps/server/src/services/system/host-migration.ts`) | Restore from verified backup via `docs/ops/database-backup.md` | `apps/server/src/db/client.ts` |
| Browser / Desktop CUA / PTY resource leak | `apps/daemon` devices | Host browser/GUI/PTY slots | Orphaned session state on stop or crash | Bounded lifecycle teardown per owner session | Restart Runner daemon if OS handle remains held | `docs/tla/runtime/BrowserActivityLifecycle.tla`, `DesktopCuaLifecycle.tla`, `ManualShellPtyLifecycle.tla` |
| Coordinator sign-in wait or IM channel outage | `apps/server` IM & auth | Remote notifications / sign-in | Expired login relay or channel send failure | Keeps task queued in wait state; surfaces retryable status in Web/desktop UI (`apps/server/src/services/im/`) | Re-authorize channel or complete sign-in in UI | `docs/tla/runtime/CoordinatorSignInWait.tla` |
| ACP public registry CDN outage | `apps/server` ACP registry | Registry catalog browsing | HTTP timeout (`8_000 ms`) or non-2xx from CDN | Serves disk-cached snapshot (`15 min` TTL, `60 s` failure backoff) or built-in `ACP_PUBLIC_REGISTRY_PRESETS` (`apps/server/src/services/oar/acp-registry.ts`) | None needed; core installed harnesses continue uninterrupted | `apps/server/src/services/oar/acp-registry.ts` |

## Operator Incident Triage

1. **Check live health first**: Run `node scripts/ops/verify/agent-passage.mjs health --target prod` (see `docs/ops/production-checks.md`) to compare deployed SHA, runner versions, disk free space, and coordinator tools.
2. **Isolate control-plane vs runner**: Verify whether failures affect all projects (control plane / SQLite / provider outage) or one machine (`machine_presence`, `runner_disk_low`, `runner_memory_low`).
3. **Never bypass fencing invariants**: Do not force-merge around `head-moved`, do not delete active worktrees while a step holds a live `runEpoch`, and do not edit production SQLite directly outside backup/restore procedures (`docs/ops/database-backup.md`).
4. **Verify after recovery**: Confirm stranded tasks exit `parked_offline` / `rate_limited`, confirm no negative-control regressions in `docs/tla/`, and record permanent guardrails as tests or CI gates.

## Related Documents

- [03. Merge Queue & Delivery Pipeline](/docs/architecture/03-merge-queue-and-delivery/)
- [10. Security, Formal Verification & Operations](/docs/architecture/10-security-verification-and-operations/)
- [12. Protocol Contracts, Wire Schemas & Performance Budgets](/docs/architecture/12-protocol-contracts-and-schemas/)
- [ADR-0008: TLA+ Models & Ratchet CI Gates](/docs/adr/0008-formal-tla-and-ratchet-ci-gates/)
