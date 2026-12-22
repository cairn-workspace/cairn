# Failure-surface send (detail-page composer failed phase, #320/#322)

Users type feedback into the failed task's detail-page composer and send it -> triggers a feedback-carrying restart of a new round (not the steer semantics). The wire has moved since the first verification: the composer send is `POST /api/todos/{id}/messages {content, clientMessageId}` (201) and the server applies the restart internally (`thread-message.ts` `deliver()` dispatches `action:"restart"` on the failed phase; `POST /api/builds/{id}/steps` with the restart action still exists for the coordinator/retry callers and answers 202 `{delegated:true}`). With hc dispatch on (herdr-core available), the restart delegates to `startHcThreadBuild`: a new build row (prevPhase=failed, triggerSource=user), no step rows, and the feedback becomes the new execution terminal's initial prompt (visible in its argv and in the detail page's live terminal pane). Without hc, the legacy path writes the feedback as a user row in the new conversation and enqueues a first step whose prompt carries it. The restart receipt (`delivered:"restart"` + the new conversationId) is durable in the `client_message` ledger either way.

## Sub-features

- `failed-composer-send` the failed-phase detail-page composer is editable + sendable (not read-only); the send button goes through the restart semantics.
- `restart-action-wire` send -> `POST /api/todos/{id}/messages` 201 with `delivered:"restart"` in the response (the server funnels the failed phase into the restart action).
- `restart-new-build` the server starts a new build (prevPhase=failed, triggerSource=user); todo.latestBuildId advances. The old withPlan-carry is gone — restarts are always withPlan=false since the plan round was retired.
- `restart-feedback-carriage` the feedback reaches the new round: under hc dispatch it is the terminal's initial prompt (argv of the spawned harness); the restart receipt in `client_message` ties the user's send to the new conversation.
- `restart-phase-gate` restart on a superseded or non-failed build is rejected 409 (the phase gate plus the latestBuildId gate).

## How to get to it (user POV)

- The failed task's detail page (`/app/todo/:id`, phase=failed) -> composer input with feedback -> the send button.
- Driving (`vp.mjs list failed-send` lists all cases and usage): see below.

## Driving it with verify-cairn

Preconditions:

1. `launch.mjs` brings the isolated stack up, `doctor.mjs` fully PASS.
2. Seed a failed-phase todo: `node .claude/skills/verify-cairn/scripts/setup-failed-todo-seed.mjs` — it creates the project/todo over the API, then constructs a permanent-class failed round directly in SQLite (the failure text matches the missing-tool permanent class, so the automatic retry system parks it and the failed state is stable; a transient error would be auto-retried away before the drive). The seed proves stability over 12s and prints `{todoId, buildId, ...}` JSON. No daemon is needed: verifying the restart enqueue needs only the server surface.
3. `node .claude/skills/verify-cairn/scripts/vp.mjs drive failed-send restart-with-feedback -- <todoId> <buildId>`.

- **Failure-surface send path.** The failed todo's detail page -> composer filled with feedback -> click send -> POST /api/todos/:id/messages 201 delivered=restart -> a new build starts + the feedback reaches the new round's terminal.
- **Truth.** Response 201 with `delivered:"restart"`; latestBuildId advances to a new build row (prevPhase=failed, triggerSource=user); the `client_message` ledger rows a `delivered:"restart"` receipt scoped to the todo pointing at the new conversation; under hc dispatch a terminal carrying the feedback text in argv exists (`GET /api/teams/:id/hc/terminals`); negative: restart on the superseded old build -> 409. The phase right after the send is intentionally not asserted: the new round's own outcome (in the verify stack the harness usually fails fast — no model access — and may even auto-retry) decides it, which is not what restart semantics promise.
- **Cost note.** With hc dispatch on, every restart spawns a real harness terminal on this machine through herdr-core (in the verify stack it typically hits a rate or auth limit and blocks); kill the terminals a drive leaves behind (`herdr-core ls --label cairn_team_id=<teamId>` / `herdr-core kill <t>`) — the teamId is in the seed output.

## Gotchas

- restart != steer: steer interrupts a running round, restart is a feedback-carrying restart after failure (failed phase, composer send) — the server funnels them by phase inside `POST /api/todos/:id/messages`.
- The restart starts a **new build**, not a continuation of the old build; todo.latestBuildId points at the new build.
- `message.content` is a **JSON column** — a user row is a JSON string literal; seeding plain text breaks every read with "malformed JSON" (measured).
- The composer `.composer-input` is a contenteditable PlainEditor div, not an input element: `fill()` works, but read the draft back with `innerText()`, not `inputValue()`.
- A seeded failed todo must carry a **permanent-class** failure (missing tool, config, spend limit): transient classes are owed automatic retries and the coordinator/retry machinery restarts the task on its own (measured: builds with triggerSource=retry appear within ~2 minutes).
- **Verification state (2026-12-05)**: harness re-repaired for the hc-dispatch product — new seed `setup-failed-todo-seed.mjs` + rewritten `drive-failed-send.mjs` 12 checks all green on a live stack.
