# Segment-row sealing (#955)

When the chief runs a round, the model's continuous output is sealed into transcript rows at the **write end** (daemon) per "one continuous run of same-type increments" - sealing writes the journal + reports in real time (the fifth shape `transcript_row`, the server persists then broadcasts). So the streaming phase and the persistence phase share one source: the same segment is both the row that appears instantly during streaming and the row in the final draft. Tool calls are independent records (not segments); thinking gets its own single-line row per segment. Sealing trigger = type change / tool arrival / message end / step finish.

The client does **no splitting at all**: after each segment persists in real time, the web's existing #857 handoff turns that round's text into a persisted row, the typing tail keeps only the "current unsealed segment".

## Sub-features

- `segment-order` — the body segment sorts **before** the tool row that follows it (seal first at the moment the tool arrives). The persisted row's createdAt is forced monotonic, the segment order does not jitter from same-millisecond ties.
- `thinking-row` — thinking still seals as its own persisted row in the journal; the current Coordinator surface intentionally does not render thinking as a standalone row (`chiefRowShows` returns false), so the drive now asserts persistence/order rather than visibility.
- `inflight-tool-row` — tool calls are independent persisted records; the current Coordinator surface does not flatten them as standalone rows while in flight, so the drive asserts the start half lands in DB/SSE order and does not require a visible "calling X" row.
- `hub-clear-law` — the in-flight text buffer is only terminated by persisted rows other than "tool rows / thinking-only rows". A tool row's report carries a 500ms/2000ms retry chain and can arrive late; the old law (any row clears) would wipe the next segment while it is still streaming.

## How to get to it (user POV)

- Open the Coordinator surface (Cmd+J) and send a line; sealed body segments appear as they persist. Thinking and tool internals remain available in the transcript/run surfaces rather than as standalone Coordinator rows.
- Driving: `vp.mjs list chief-segments` lists usage:
  - `vp.mjs drive chief-segments compress-model-select`: the compression-model selector already deleted with #1259/#1260.
  - `vp.mjs drive chief-segments segment-sealing`: live wire/DB/SSE sealing probe; use a fresh stack because it writes the global Coordinator thread.
  - `vp.mjs drive chief-segments stream-catchup`: live SSE catch-up probe; use a fresh stack because it writes the global Coordinator thread.

## Driving it with drive-chief-segments.mjs

Preconditions: `launch.mjs` already started the isolated stack (fresh DB); proxy env all unset.

```sh
env -u http_proxy -u https_proxy -u all_proxy VERIFY_REPO_ROOT=<worktree> \
  node .claude/skills/verify-cairn/scripts/drive-chief-segments.mjs
```

Seeding goes through public REST + a fake machine, with two 2026-12-06 hc-dispatch adaptations: the probe enrolls the fake machine with `claudeCode.installed=true`, signed-in `accounts.claude`, and runner protocol capabilities, then pins `routing-rules/coordinator` to `provider=claude-code, machineId=<fake machine>` before posting `chief/threads` with a `clientMessageId`. That keeps the server-side Coordinator from taking the turn and makes the step machine-claimable without spending any real model quota. The probe then pushes frames per the **sealed true wire order**: `transcript_delta` (in-flight text), the fifth shape `transcript_row` (segment row), the existing shape toolCallRecord (the tool row's two halves). Zero daemon, zero LLM. 9 assertions: tool-row start-half persisted, visible sealed body text with thinking/tool internals not standalone in the current Coordinator surface, late-entry invariant, temporal persist-before-broadcast, frame-arrival DB readability, segment order, segment-row shape, frame/db order consistency, and idempotence. The temporal evidence is two-sided but still a client-side approximation rather than proof of server-internal instruction order: every live SSE `message` frame is queried against SQLite when the client parses it, and the harness also takes a SQLite `BEGIN IMMEDIATE` write lock before posting one unique transcript row. The locked probe runs immediately after another row in the same claimed step, so the 30s progress write is not due and the first blocked write in that request is the `chief_message` insert; it requires the server event loop to stall, fails if that row's frame appears while the row is absent under the lock, and after release requires the request, DB row, and frame to land. Evidence `docs/verify/955/`.

The legacy daemon-side segment sealing tests were retired during the OAR vNext Stage 1B-1 daemon cleanup.

## Gotchas

- **The row id must be unique per run**: `chief_message`'s idempotent upsert uses id as the conflict key and `set` does not change `threadId` - reusing the same `call-1` makes the second run's row write back into the **first** run's thread.
- **An external read-only connection cannot read the just-persisted rows**: the server connection holds the WAL, a new connection reads the old snapshot. Assertions go through the server's own read face (`GET /api/conversations/{id}/messages`), SQLite is only the on-disk artifact.
- The read face returns `content` **already parsed** as array/object, the probe internally sends the string shape.