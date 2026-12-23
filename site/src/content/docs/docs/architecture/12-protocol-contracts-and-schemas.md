---
title: "12. Protocol Contracts, Wire Schemas & Performance Budgets"
description: "This reference documents Cairn's versioned wire contracts between clients (apps/web, apps/nsh, apps/tauri), the control plane (apps/server), and outbound-onl..."
---

This reference documents Cairn's versioned wire contracts between clients (`apps/web`, `apps/nsh`, `apps/tauri`), the control plane (`apps/server`), and outbound-only Runners (`apps/daemon`). All runtime payloads are validated with Zod schemas owned by `packages/shared`.

## Realtime SSE Lifecycle

Clients keep a single persistent team stream and update their active conversation subscriptions dynamically without reconnecting.

```mermaid
sequenceDiagram
  participant Client as Client (Web / nsh)
  participant Server as Server (apps/server)
  participant Store as Stream Store (oar-stream-store)
  Client->>Server: GET /api/teams/:id/stream
  Server-->>Client: hello (connectionId, followRevision)
  Client->>Server: PUT /api/streams/:connectionId/conversations
  Server->>Store: Read from afterSeq / checkpoint
  Store-->>Server: records / checkpoint
  Server-->>Client: conversation envelope (records | text_delta | activity)
  Note over Client,Server: Ping every 10s - server restart closes with 1012
  Client->>Server: Reconnect with last globalSeq
  Server-->>Client: gap (afterSeq, expectedSeq) if missing
```

## REST API Surface (`apps/server/src/routes/`)

| Domain | Route modules | Responsibility |
|---|---|---|
| Core & bootstrap | `apps/server/src/routes/bootstrap.ts`, `apps/server/src/routes/core.ts`, `apps/server/src/routes/deploy.ts` | Owner identity, teams, initial state snapshot, health/deploy metadata |
| Coordinator & chat | `apps/server/src/routes/coordinator.ts`, `apps/server/src/routes/conversations.ts`, `apps/server/src/routes/drafts.ts` | Main Coordinator turns, quick replies, attachments, drafts |
| Tasks & runs | `apps/server/src/routes/todos.ts`, `apps/server/src/routes/runs.ts`, `apps/server/src/routes/helpers.ts` | Task lifecycle, run timelines, helper delegation |
| OAR runtimes & streams | `apps/server/src/routes/oar-runtimes.ts`, `apps/server/src/routes/oar-streams.ts` | Harness inventory, account login relay, durable stream reads |
| Machine Runners | `apps/server/src/routes/machine.ts`, `apps/server/src/routes/machine-auth.ts`, `apps/server/src/routes/machine-callbacks.ts`, `apps/server/src/routes/machine-presence.ts`, `apps/server/src/routes/runner-install.ts` | Enrollment challenge, presence heartbeat, claim/callback loop, installer |
| Projects & knowledge | `apps/server/src/routes/projects.ts`, `apps/server/src/routes/memories.ts`, `apps/server/src/routes/resources.ts` | Repositories, git settings, Memory/AutoDream, Skills/MCP |
| Artifacts & files | `apps/server/src/routes/artifacts.ts`, `apps/server/src/routes/artifact-notes.ts`, `apps/server/src/routes/uploads.ts`, `apps/server/src/routes/message-files.ts` | HTML reports, review notes, chunked uploads, attachments |
| Devices, IM & remote | `apps/server/src/routes/browser.ts`, `apps/server/src/routes/preview.ts`, `apps/server/src/routes/remote.ts`, `apps/server/src/routes/im.ts`, `apps/server/src/routes/push.ts`, `apps/server/src/routes/schedule-webhook.ts`, `apps/server/src/routes/local-api.ts` | Browser/CUA control, WebRTC signaling, Slack/WeChat, Web Push, webhooks |

## SSE Channels & Framing (`packages/shared/src/protocol/sse.ts`)

| Channel | Endpoint | Audience | Key limits & constants |
|---|---|---|---|
| `team` | `/api/teams/{id}/stream` | Browser / `nsh` / Tauri | Single tab stream carrying presence, todos, builds, notifications, account events, and subscribed `conversation` envelopes |
| `conversation` | `/api/conversations/{id}/stream` | Mobile clients | Direct per-conversation transcript stream |
| `machine` | `/api/machine/stream` | `apps/daemon` | Low-latency wake signal for step claim and sync commands |

Key timing and framing constants:
- `TEAM_STREAM_PING_INTERVAL_MS`: `10_000` ms keepalive heartbeat.
- `STREAM_RESTART_CLOSE_CODE`: `1012` (triggers clean client reconnect without error banners).
- `MAX_STREAM_CONVERSATIONS`: `16` concurrent subscribed conversations per browser connection.

## Outbound Runner Wire Contracts

| Contract | Source | Hard limits |
|---|---|---|
| Runner control & telemetry | `packages/shared/src/protocol/machine-wire.ts` | `MACHINE_ENROLL_CHALLENGE_SUBJECT = 'enroll'`; legacy host keys max `8` |
| Step claim payload | `packages/shared/src/protocol/claim-payload.ts` | Versioned (`CLAIM_PAYLOAD_VERSION`) with local merge & folder commands |
| Durable stream append | `packages/shared/src/records/stream.ts` | `1–500` records per append batch; checkpoint every `1000` records (`DEFAULT_CHECKPOINT_EVERY_RECORDS`) |
| Git receipt | `packages/shared/src/records/stream.ts` | `GIT_RECEIPT_MAX_FILES = 10_000` (overflow counted in `omittedFiles`) |
| MCP tool output gate | `packages/oar-runtime/src/mcp-result-gate.ts` | `8 KB` inline limit (`DEFAULT_MAX_RESULT_BYTES`), `64 MB` LRU cache, `2 KB` preview sample, `query_result` JMESPath drill-down |

## Custom HTTP Headers & WebSocket Subprotocols

All Cairn-specific headers are centralized in `packages/shared/src/protocol/headers.ts` (`CAIRN_HEADERS`):

| Group | Header names |
|---|---|
| Upload & Range | `x-cairn-filename`, `x-cairn-caption`, `x-cairn-total-size`, `x-cairn-range-start`, `x-cairn-range-end`, `x-cairn-partial` |
| OAuth Relay | `x-cairn-oauth-status`, `x-cairn-oauth-kind`, `x-cairn-oauth-reason`, `x-cairn-oauth-connector` |
| Stream & Delivery | `x-cairn-connection-id`, `x-cairn-signal-ticket`, `x-cairn-delivery`, `x-cairn-refresh` |
| Automation & Devices | `x-cairn-automation-id`, `x-cairn-owner-channel`, `x-cairn-computer-ack`, `x-cairn-browser-auth` |

WebSocket subprotocol prefixes (`WS_SUBPROTOCOL_PREFIXES` in `packages/shared/src/error-codes.ts`):
- `cairn-screen.` — desktop/browser live screen framing
- `cairn-pty.` — interactive terminal PTY bridge

## Structured Error & Reject Codes

| Registry | Source | Values |
|---|---|---|
| `DISPATCH_REJECT_CODES` | `packages/shared/src/error-codes.ts` | `runner_disk_low`, `runner_memory_low`, `project_max_concurrent`, `runtime_unsupported`, `capability_mismatch`, `no-signed-in-runner`, `project-on-other-machine` |
| `CLIENT_ERROR_CODES` | `packages/shared/src/error-codes.ts` | `session_closed`, `session_not_found`, `stale_run_epoch`, `cursor_expired`, `worktree-dirty` |
| `TASK_SHIP_CONFLICT_REASONS` | `packages/shared/src/records/stream.ts` | `not-a-project-task`, `no-git-workspace`, `nothing-to-ship`, `already-shipping`, `session-running`, `head-moved` |
| `gitReceiptReasonSchema` | `packages/shared/src/records/stream.ts` | `no_changes`, `push_refused`, `repo_missing`, `commit_failed`, `receipt_failed` |
| `taskShipReasonCodeSchema` | `packages/shared/src/records/stream.ts` | `direct_push_failed`, `custom_instruction_no_update` |
| `STEP_FAILURE_KINDS` | `packages/shared/src/task-failure.ts` | `disk`, `quota`, `capacity`, `model_unavailable`, `runtime_outdated`, `network`, `other` |

## Quantitative Performance Budgets & SLOs

Client budgets are versioned in `apps/web/perf/budgets.json` and ratcheted monotonically in CI by `scripts/gates/perf-budget-ratchet.mjs` (any loosened ceiling fails CI unless explicitly justified).

| Metric | Ceiling | Meaning |
|---|---|---|
| `coldStartMs.median` / `coldStartMs.max` | `2000 ms` / `3000 ms` | First interactive workbench render |
| `keystroke.idle.p95Ms` / `keystroke.streaming.p95Ms` | `32 ms` / `36 ms` | Composer responsiveness while idle or streaming |
| `stream.loafOver50` / `stream.loafMaxMs` | `8` / `250 ms` | Long animation frames during heavy token streaming |
| `scroll.loafOver50` / `scroll.loafMaxMs` | `10` / `400 ms` | Scroll smoothness budget in long transcripts |
| `memory.heapMb` / `memory.pssMb` | `40 MB` / `450 MB` | Renderer JS heap and total resident footprint |
| `initialJsGzipKb` | `480 KB` | Initial compressed JavaScript bundle budget |
| `cls.project-switch` / `projectSwitch.greetingFlash` | `0.01` / `0` | Zero layout jump or flash on project switch |
| `flicker.opacityDip` / `flicker.blink` / `resize.blankScreen` | `0` / `0` / `0` | Zero visual flicker or blank resize frames |

## Related Documents

- [05. OAR Runtime & Harness Boundary](/docs/architecture/05-oar-runtime-and-harnesses/)
- [09. Clients, Realtime Sync & Local-First](/docs/architecture/09-clients-realtime-and-local-first/)
- [13. Failure Modes, Recovery & FMEA Matrix](/docs/architecture/13-failure-modes-and-fmea/)
- [14. Domain Events & State Transition Catalog](/docs/architecture/14-domain-events-and-state-catalog/)
