# @xiechimon/cairn

The server: Hono REST + SSE (all SSE, no WebSocket), SQLite (better-sqlite3 + Drizzle, migrations in the repo with CI drift validation), seeded with one user and one team. The protocol vocabulary has a single source in `@cairn/shared` (`packages/shared/src/protocol/`; route contract tests = `test/wire.test.ts`).

## Running

```sh
pnpm dev:server          # tsx watch (development)
pnpm --filter @xiechimon/cairn start
PORT=8791 CAIRN_HOME=/tmp/cairn-demo bash apps/server/scripts/demo.sh  # demo surface (start the server in another window)
```

## Data root (single data root, backup = copy the directory, 01 §4.2)

Default `~/.cairn/server/` (`CAIRN_HOME` overrides the home directory; the directory name is the brand slot, #109):

| File | Content |
|---|---|
| `server.db` | SQLite with 24+1 tables (the 01 §6 locked list; WAL) |
| `secretbox.key` | SecretBox keyfile: 32 random bytes (base64), mode 0600, generated on first start (01 §4.2) |

Skills live beside it in `~/.cairn/skills/` (`CAIRN_SKILLS_DIR` overrides); back them up with `backup-server-db.sh --skills <dir> --skills-out <dir>`.

## The three key layers

- **At rest**: provider keys and team Secret values are uniformly encrypted with AES-256-GCM before persisting (envelope = `v1` version header + iv + ciphertext + authTag); the key source is the local keyfile, with no external KMS or passphrase derivation introduced (locked by Q5).
- **Runtime**: model keys are issued per step (`services/credentials.ts` resolution chain; the HTTP endpoint `/api/machine/token/{stepId}` is wired in M3), held in executor memory, and never persistently written to disk; team Secrets are issued per the Agent authorization set (narrowed by step kind: plan/review/chief steps always get empty) — the plaintext appears only in the `token/{stepId}` response and is not pre-placed in the task shell environment: the daemon holds the truth, and the agent takes it explicitly through the per-step retrieval channel.
- **API surface**: key-class fields are **write-only masked** — GET never returns `apiKey` / secret values; apiKeys are stored as a hash (SHA-256), not a reversible value, and the create response carries the plaintext once as `cairn_<48hex>` ("Please copy the key now; it is shown only once."); after that, list rows show the masked `cairn_afe07565…`.

> **Guardrail: losing the keyfile = all existing provider keys and team Secret values are dead and must be re-entered.**
> Encryption is at-rest disk protection, not a recoverable backup — "encrypted ≠ recoverable". Backing up the data root together with
> `secretbox.key` is a complete backup; copying only `server.db` without the keyfile leaves the ciphertext permanently undecryptable.

Threat model: the self-host scenario = at-rest disk protection on the local machine + minimal runtime exposure; it does not promise multi-tenant isolation.

## Notifications

The SSE team stream `notification` event types: `plan_ready` (enters confirm) / `build_review` (enters review, including scheduled rounds) / `todo_done` / `todo_failed` (enters done / failed) / `schedule_run` (a scheduled run finished) / `chief_message` (Chief thread message, wired in M4) / `marked_unread` (user marked a thread unread); the web layer shows desktop popups only for the original types. `POST /api/teams/{id}/notifications/{entityId}/read` and `.../unread` flip `readAt`. The row id is the composite key `<userId>:<entityId>` (upsert on the same key); unread linkage via `GET /api/teams/{id}/notifications` → `{unreadThreadIds}`. No Web Push/VAPID (an intentional divergence already ruled on; desktop popups = the web page layer calling `new Notification()` when `document.hidden`).


## Coordinator

Each chief (one per user and team) has exactly one active Coordinator thread; a partial unique index on `chief_thread(chiefId)` enforces it. `GET /api/teams/{id}/chief/threads` lists the team's chief threads, `GET /api/conversations/{id}/messages` pages a thread's messages (newest page first, cursor via `nextCursor`), and `POST /api/teams/{id}/chief/threads` (body `{content, clientMessageId, projectId?}`) sends into the Coordinator thread; `projectId` only tags the turn and prefixes the prompt like the composer project chip. `POST /api/projects/{id}/archive` and `.../unarchive` set or clear `project.archivedAt`. A send, or a retry of a failed turn tagged with an archived project, answers 409, Coordinator tool writes whose project, task or build belongs to an archived project are refused, and its scheduled tasks do not come due. Migration 0085 moved the messages of every other thread of a chief into its Coordinator thread, tagging them with their old thread's project, and archived those threads; archived threads refuse sends and retries.
