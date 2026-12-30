# Checks on a running product

CI proves the code. These checks prove that the product works once it runs, with a real server, Runner and model. There is no shared production server: people run Cairn from the app or from the Docker image, so every check here starts its own stack.

## After a change lands

Use a worktree at the landed commit (`git fetch origin main && git worktree add --detach <dir> origin/main`). `agent-passage.mjs` exits 2 without a verdict when `scripts/ops` is behind `origin/main`.

```sh
node scripts/ops/verify/agent-passage.mjs top-journeys --target local --own-stack --live --out <dir>
```

For a change in the app, use the state you changed once in a build that contains the commit (`docs/ops/verify-stack.md`).

## Real-model smoke check every night

A Linux computer with a Runner can run one real Claude Code check each night through `cairn-real-smoke.timer`. Set `CAIRN_REPO` in `~/.config/cairn/real-smoke.env`, install the units from `infra/systemd/`, then read the result:

```sh
node "$CAIRN_REPO/scripts/ops/verify/check-real-smoke.mjs"
```

A successful run writes `$CAIRN_HOME/smoke.json`. A missing, old, malformed or failed record makes the command exit nonzero.

## Access tokens of a server

`~/.cairn-server/token` opens the owner's server. Only `scripts/ops/verify/agent-passage.mjs` reads it. Keep it, `Bearer` values and `cairn_auth` cookies out of commands, scripts, logs and reports.

## Gate 2 resilience real-run check (isolated stack only)

`scripts/ops/verify/gate2-real-run.mjs` verifies the Gate 2 invariants on an isolated scratch stack (its own `CAIRN_HOME` and ephemeral loopback port; it refuses port `8787` and `~/.cairn-server`): server `SIGKILL` + restart, runner `SIGSTOP`/`SIGCONT` past the 45 s grace, and runner kill + restart. It exits nonzero on any non-contiguous `globalSeq`, duplicate `(runEpoch, oarSeq)`, torn JSONL line, session stuck `active`/`opening`/`stopping`, or leftover descendant process under the isolated home. Keep `--out` logs outside git.

```sh
node scripts/ops/verify/gate2-real-run.mjs --out /tmp/gate2-logs
node scripts/ops/verify/gate2-real-run.mjs --audit-only --home /tmp/cairn-isolated-home
```

Keep the output of every check in the gitignored evidence directory, never in the repository.

## Related

- Commands of `agent-passage.mjs`: `scripts/testing/verify-cairn/features/agent-passages.md`.
- How code lands: `docs/ops/landing.md`.
- The isolated stack: `docs/ops/verify-stack.md`.
