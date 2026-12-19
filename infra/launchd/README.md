# cairn daemon launchd keepalive (macOS user domain)

Reboot-proof singleton supervision for the local executor daemon. The daemon
itself already survives crashes (supervisor) and server outages (claim
backoff, cap 30s) — what was missing is anything that restarts it after a
reboot. This job closes that gap.

## Install

```sh
infra/launchd/install.sh
```

Renders the plist into `~/Library/LaunchAgents/com.xiechimon.cairn-daemon.plist`,
copies the guarded wrapper to `~/.cairn/cairn-daemon-run.sh`, and bootstraps
`gui/$(id -u)`. Installed copies live outside the repo, so deleting checkouts
never orphans the job; re-run after pulling daemon updates. An already-rendered
plist is never migrated in place — re-running `install.sh` is the fix (it
re-renders in place; kickstart as printed to apply).

## Premise (read before rebooting)

- The job starts the equivalent of `pnpm dev:daemon`
  (`tsx src/cli.ts start -f`) from the main checkout, with the node found
  on PATH at install time (or `--node PATH`) pinned by absolute path. No
  login shell, no PATH guessing at run time.
- The dev server on `:8787` is NOT managed here. If it is down, the daemon
  logs claim backoff and attaches once the server is up — start the server
  (`pnpm dev` in the main checkout) after a reboot; the daemon needs no kick.
- Enrollment is reused from `~/.cairn` (machine.json). First-ever enroll
  still goes through the browser flow, not this job.
- Exactly one daemon per checkout: if another daemon (a manual `pnpm dev:daemon`,
  a supervisor-mode `start`, or the previous instance still shutting down after
  `launchctl kickstart -k`) is running on this checkout, the wrapper waits up to
  20 s (`CAIRN_RUN_TWIN_WAIT_S`) for it to exit and then starts. If it is still
  there, the wrapper exits 75, so launchd tries again after the 30 s throttle
  and takes over once the other daemon stops.
  Crash kills restart; restart storms are capped at one per 30s.

## Operate

```sh
launchctl list com.xiechimon.cairn-daemon   # state; second column is exit code
tail -f ~/.cairn/launchd-daemon.out.log    # wrapper + daemon stdout
tail -f ~/.cairn/daemon.log                # daemon structured log
launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon  # restart
infra/launchd/install.sh --uninstall  # bootout + remove plist
```

Never load this with sudo: a system-domain copy would need a reboot to take
effect and must not exist — `install.sh` refuses root.

## Test jobs (never disturb the real daemon)

```sh
infra/launchd/install.sh --label com.xiechimon.cairn-daemon.test \
  --repo <scratch-checkout> --home /tmp/cairn-launchd-test --server http://127.0.0.1:9
```

The guard keys on the job's own home/server/cwd, so a test job neither sees
nor touches the production daemon. Remove with
`install.sh --uninstall --label <same-label>`.
