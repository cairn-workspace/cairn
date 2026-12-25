# Production checks

Nothing deploys `main` by itself: a merge changes no running server, and landing has no production step. Someone who runs a server updates it on purpose (Docker: `docs/deploy/self-hosted-vps.md`).

The checks here are for a server that is running, when a task asks for one. It is somebody's real environment, so verification there is limited to its version and `GET` requests and never creates projects, tasks, sessions or devices. `scripts/ops/verify/agent-passage.mjs` refuses every other `--target prod` command before it connects; it reaches the server through the `tw-dev` ssh alias unless `AGENT_PASSAGE_SSH_HOST` says otherwise.

Run these from an up-to-date worktree (`git fetch origin main && git worktree add --detach <dir> origin/main`), never from a long-lived checkout: `agent-passage.mjs` exits 2 without a verdict when `scripts/ops` is behind `origin/main`.

```sh
node scripts/ops/verify/agent-passage.mjs health --target prod --expect-sha <deployed-sha>
node scripts/ops/verify/agent-passage.mjs api --target prod GET /api/user/me
node scripts/ops/verify/agent-passage.mjs api --target prod GET /api/teams/<teamId>/skill-learning?limit=20
```

The second `GET` lists the team's recent idle skill reviews, newest first,.

Commands that write run on an isolated stack in a worktree at the landed SHA:

```sh
node scripts/ops/verify/agent-passage.mjs top-journeys --target local --own-stack --live --out <dir>
```

## Nightly real-model smoke

The Linux daemon host can run one real Claude Code smoke check each night through `cairn-real-smoke.timer`. Configure `CAIRN_REPO` in `~/.config/cairn/real-smoke.env`, install the units from `infra/systemd/`, then inspect the result with:

```sh
node "$CAIRN_REPO/scripts/ops/check-real-smoke.mjs"
```

A fresh successful smoke writes `$CAIRN_HOME/smoke.json`; missing, stale, malformed or failed records make the checker exit nonzero.

## What each production command does

| Command | What the agent gets | What stays on the server host |
|---|---|---|
| `health --target prod [--expect-sha <sha> [--wait-deploy]]` | Deployed SHA, runner SHA, Coordinator tools and runner connectivity as `PASS/FAIL` checks ending in `RESULT PASS/FAIL`; `--wait-deploy` re-checks every 60s until the SHA is deployed and its deploy record is written, and the exit code is the verdict | Everything; it only reads |
| `api --target prod GET <path>` | `{status, data}` as redacted JSON; exit 1 on HTTP 4xx/5xx | The owner token, read per request and sent as `Authorization` to `127.0.0.1:8787` |

Both run through `ssh -o BatchMode=yes tw-dev` (or locally when `AGENT_PASSAGE_PROD_LOCAL=1` or the short hostname is `tw-dev`). `AGENT_PASSAGE_SSH_HOST` and `AGENT_PASSAGE_PROD_PORT` override the defaults.

## Never read the token file

Never read or print `~/.cairn-server/token`: do not run `cat`, `sed`, `awk`, `grep`, `head`, `tail`, `cut`, `scp`, `cp`, `rsync` or `readFileSync` against it, and do not paste a `Bearer` value or a `cairn_auth` cookie into a script, a log or a report. The only supported reader is `scripts/ops/verify/agent-passage.mjs` itself.

## Failures the agent sees

| Situation | Output | What to do |
|---|---|---|
| A write or journey command aimed at prod | `--target prod is read-only: ...` | Run it with `--target local --own-stack` in a worktree at the landed SHA |
| Token file missing or empty on the server host | `owner token file is missing or empty on the server host` | Check `~/.cairn-server/token` on the server host as the owner; do not copy it |
| Remote command fails | Redacted stderr; `Authorization`, `Cookie` and `Bearer` values are masked | Fix the remote condition; do not re-run with the token in the command |
| A `GET` returns 4xx/5xx | `{status, data}` with exit 1 | Report the API problem, not the credential |
| A runner is behind the latest release for under 45 minutes | `PENDING runner-current:<name>` / `PENDING runner-sha-match`, `RESULT PENDING`, exit 0 | Runners self-update within the window (measured p95 31 min); `--wait-deploy` re-checks until it clears, and past 45 minutes the check FAILs and names the lag |
| A runner is offline and behind the latest release | `PASS runner-current:<name>` with `(offline)` | An offline machine cannot update; it updates on its next connection, and the check applies again from then |
| The deployed SHA lacks the landed commit | `health` fails `prod-deploy-sha` | Tell the owner which commit the server runs; do not deploy it |

Keep verification output in the gitignored evidence directory or under `~/Pictures/cairn-review/`, never in the repository.

## Gate 2 resilience real-run check (isolated stack only)

`scripts/ops/verify/gate2-real-run.mjs` verifies the Gate 2 invariants on an isolated scratch stack (its own `CAIRN_HOME` and ephemeral loopback port; it refuses port `8787` and `~/.cairn-server`): server `SIGKILL` + restart, runner `SIGSTOP`/`SIGCONT` past the 45 s grace, and runner kill + restart. It exits nonzero on any non-contiguous `globalSeq`, duplicate `(runEpoch, oarSeq)`, torn JSONL line, session stuck `active`/`opening`/`stopping`, or leftover descendant process under the isolated home. Keep `--out` logs outside git.

```sh
node scripts/ops/verify/gate2-real-run.mjs --out /tmp/gate2-logs
node scripts/ops/verify/gate2-real-run.mjs --audit-only --home /tmp/cairn-isolated-home
```

## Wait-retry front proxy

`cairn-proxy.service` (`:8787`) forwards to `cairn-server.service` (`127.0.0.1:8786`), so a restart of the server queues in-flight requests instead of returning connection errors.

## Related

- Agent-passage commands: `.agents/skills/verify-cairn/features/agent-passages.md`.
- Local isolated stacks: `.agents/skills/verify-cairn/SKILL.md`.
