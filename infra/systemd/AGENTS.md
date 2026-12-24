# Host systemd units

- Every host user unit that runs files from a repo checkout has one source here and one installer, `scripts/ops/deploy/install-host-units.sh`. Never hand-write or sed-edit such units in `~/.config/systemd/user/`.
  - Group `deploy-build`: everything in `infra/systemd/deploy-build/`, referencing repo files as `%h/deploy-build/<path>`.
  - Group `eval`: the `EVAL_UNITS` list in `scripts/ops/deploy/host-units.mjs`, referencing `%h/cairn-eval/repo/<path>`. A new unit in `infra/systemd/` that references either root and is not listed fails `host-units.test.mjs`.
- The installer refuses to write anything when a referenced path is missing from its own tree (naming the unit and path), so the installed units keep working. It never restarts a service.
- `install-host-units.sh` writes `# Managed-by: cairn-host-units group=<group>` into every installed unit and automatically disables, stops, and deletes units removed from that group on the next sync (including legacy unmarked units referencing `%h/deploy-build/` or `%h/cairn-eval/repo/` and their timers).
- `deploy-watch.sh` keeps both groups following the tree: `reapply-host-units.sh` re-installs group `deploy-build` whenever `~/deploy-build` advances (and returns the checkout to the previous commit if it cannot); group `eval` is re-installed from the deployed commit's tree after each deploy. Failures open a `deploy host units:` issue.
- `scripts/ops/deploy/host-units.test.mjs` (CI `ops-tests`) fails when a template points at a path the tree no longer has: move or delete a script and its unit in the same commit.
- `scripts/ops/verify/install-self-use-eval.sh` still sets up the eval home, srt sandbox and checkout, and installs the eval units through the same installer.
- Other units here (`cairn-server`, `cairn-proxy`, restore-drill, real-smoke, nightly-scan, app-token-mint) run from the server install or are installed by their own docs.
