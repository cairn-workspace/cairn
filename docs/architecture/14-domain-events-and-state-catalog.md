# 14. Domain Events & State Transition Catalog

This catalog maps Cairn's canonical state machines, semantic status groups, durable journal record kinds, and realtime SSE event payloads so contributors never duplicate lifecycle predicates across packages.

## Aligned Core State Machines

```mermaid
flowchart TD
  T1["Todo.phase: todo -> queued -> planning"] --> T2["confirm -> building"]
  T2 --> T3["needs_input / waiting_merge"]
  T3 --> T4["done / failed / stopped / closed"]

  S1["OarSessionStatus: opening -> active"] --> S2["waiting_approval / waiting_question / needs_attention"]
  S2 --> S3["rate_limited / parked_offline / warm_idle"]
  S3 --> S4["completed / failed / interrupted / disposed"]

  M1["TaskShipState: queued -> shipping"] --> M2["shipped"]
  M1 --> M3["failed (retryable)"]
```

## `Todo.phase` Contract (`packages/shared/src/phase.ts`)

| Phase | Section | Left control | Allowed actions | Primary action |
|---|---|---|---|---|
| `todo` | `up_next` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `queued` | `working` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `planning` | `working` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `confirm` | `needs_input` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `building` | `working` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `needs_input` | `needs_input` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `waiting_merge` | `needs_input` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `done` | `resolved` | `status-icon` | `archive`, `open` | `open` |
| `failed` | `failed` | `status-icon` | `retry`, `archive`, `open` | `open` |
| `stopped` | `resolved` | `status-icon` | `retry`, `archive`, `open` | `open` |
| `closed` | `resolved` | `status-icon` | `archive`, `open` | `open` |

Always import semantic helpers (`isEndedPhase`, `TODO_PHASE_CONTRACT`) from `packages/shared/src/phase.ts` instead of hand-writing phase string lists.

## `OarSessionStatus` Semantic Groups (`packages/shared/src/records/stream.ts`)

Cairn defines 13 canonical session statuses (`OAR_SESSION_STATUS_VALUES`) partitioned into named semantic groups:

| Status | `ENDED` | `NON_ENDED` | `ACTIVE_WORKER_SLOT` | `INPUT_ACCEPTING` | `TURN_RUNNING` | `LIVE_OR_WARM` | `WAITING_FOR_RUNNER` | `WAITING_HOLD` | `STOPPED_PARENT` |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| `opening` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — |
| `active` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — |
| `stopping` | — | ✓ | ✓ | — | — | — | ✓ | — | ✓ |
| `warm_idle` | — | ✓ | — | — | — | ✓ | — | — | — |
| `waiting_approval` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `waiting_question` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `needs_attention` | — | ✓ | ✓ | ✓ | — | ✓ | ✓ | — | — |
| `rate_limited` | — | ✓ | — | — | — | — | ✓ | ✓ | — |
| `parked_offline` | — | ✓ | — | — | — | — | ✓ | — | — |
| `completed` | ✓ | — | — | — | — | — | — | — | — |
| `failed` | ✓ | — | — | — | — | — | — | — | ✓ |
| `interrupted` | ✓ | — | — | — | — | — | — | — | ✓ |
| `disposed` | ✓ | — | — | — | — | — | — | — | ✓ |

Before the first transcript record arrives, Runners report progress using `OAR_PREPARING_STEPS`: `fetching` → `worktree` → `dependencies` → `starting-agent`.

## Secondary Lifecycle Enums

| Enum | Source | States |
|---|---|---|
| `TaskShipState` | `packages/shared/src/records/stream.ts` | `queued`, `shipping`, `shipped`, `failed` |
| `AccountLoginState` | `packages/shared/src/protocol/sse.ts` | `starting`, `open-url`, `enter-code`, `scan`, `completed`, `failed`, `cancelled` |
| `HelperReportOutcome` | `packages/shared/src/records/stream.ts` | `completed`, `failed`, `aborted`, `rate_limited` |
| `HelperReportDeliveryState` | `packages/shared/src/records/stream.ts` | `pending`, `delivered`, `undelivered_parent_stopped` |
| `OarSessionKind` | `packages/shared/src/records/stream.ts` | `coordinator`, `worker`, `helper` |
| `StreamRecordKind` | `packages/shared/src/records/stream.ts` | `lifecycle`, `user`, `assistant`, `thinking`, `tool`, `question`, `approval`, `usage`, `error`, `checkpoint`, `raw` |
| `ThreadMessageDeliveryState` | `packages/shared/src/records/stream.ts` | `pending`, `delivered`, `rejected_stale_epoch`, `rejected_acl`, `expired` |

### Cross-Thread Message Provenance

Cross-task and Coordinator-relayed messages persist in `thread_message` (see schema module in [07](./07-storage-memory-and-skills.md)) keyed by a unique `clientMessageId`, recording sender session/`runEpoch`/`todoId`, target, `ownerQuoteIds`, `senderText`, `artifactRefs`, `handoffRequestId`, and `deliveryState`.

- **Verified quotes only**: `ownerQuoteIds` reference owner-authored messages in the same team, verified and rendered verbatim by the server from the database inside `<cited>`. Callers can never supply raw quote strings.
- **Untrusted sender text**: `senderText` is rendered inside an escaped `<note>` block under an untrusted provenance header; peer or Coordinator relay text never constitutes owner consent.
- **Open reads, star writes**: Workers may call read-only `list_peer_tasks` and `read_peer_thread` (bounded, untrusted-wrapped, team-scoped) to inspect peer threads without waking them. Cross-task writes route through the Coordinator until explicitly promoted.

## Realtime Event Catalog (`packages/shared/src/protocol/sse.ts`)

### Team Stream (`TeamStreamEvent` on `/api/teams/{id}/stream`)

| Event `type` | Producer | Client effect / invalidation |
|---|---|---|
| `hello` | Stream setup | Stores `connectionId` and `followRevision` for subscription PUTs |
| `ping` | Keepalive timer (`10 s`) | Resets connection liveness watchdog |
| `machine_presence` | Runner WS presence tracker | Updates online/offline indicator for `machineId` |
| `machine_enrollments` | Enrollment route | Invalidates pending runner enrollment list |
| `todo` | Task orchestration | Replaces cached `todo` record version `v` |
| `build` | Build / ship pipeline | Updates `build` doc version `v` and project view |
| `notification` | Notification / IM router | Displays toast/badge filtered by `targetClientId` |
| `computer.state` | Computer presence service | Refreshes live browser/CUA device state |
| `chief.updated` | Coordinator state update | Refreshes Coordinator profile/mode metadata |
| `account_login` | Runner login relay | Advances QR / device-code / OAuth sign-in modal |
| `account_switch` | Account switch coordinator | Updates active account transition banner and affected `sessionIds` |
| `account_sync` | Account sync service | Refreshes cross-runner account sync table |
| `conversation` | Stream fan-out | Delivers nested `ConversationStreamEvent` or `preview_reset` |

### Conversation Envelope (`ConversationStreamEvent`)

| Event `type` | Payload summary | Client effect |
|---|---|---|
| `ping` | `seq` | Conversation-level keepalive |
| `message` | `transcriptRow`, optional `deliveredQueue`, `clientMessageId`, `runSettled` | Appends/dedupes message and clears optimistic send |
| `text_delta` | `text` | Appends incremental assistant text token |
| `thinking_delta` | `text` | Appends incremental reasoning token |
| `step` | `stepJournalRow` | Updates step status badge and timing |
| `activity` | `stepActivity` | Updates live tool/activity indicator |

## Related Documents

- [02. Coordinator, Tasks & Helper Orchestration](./02-coordinator-and-tasks.md)
- [12. Protocol Contracts, Wire Schemas & Performance Budgets](./12-protocol-contracts-and-schemas.md)
- [13. Failure Modes, Recovery & FMEA Matrix](./13-failure-modes-and-fmea.md)
