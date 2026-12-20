# Host systemd units

- `infra/systemd/deploy-build/` is the only source of truth for host user units that run files from `~/deploy-build`. Units there reference repo files as `%h/deploy-build/<repo path>`; never hand-write or sed-edit them in `~/.config/systemd/user/`.
- `scripts/ops/deploy/install-host-units.sh` installs them (never restarts a service). `deploy-watch.sh` runs it from the new commit via `reapply-host-units.sh` every time `~/deploy-build` advances; if the commit cannot supply units whose paths exist, the checkout stays on the previous commit and the watcher opens a `deploy host units:` issue naming the unit and path.
- `scripts/ops/deploy/host-units.test.mjs` (CI `ops-tests`) fails when a template points at a path the tree no longer has: move or delete a script and its unit template in the same commit.
- Other units in this directory run from `~/cairn-eval` or the server install and are installed by their own scripts (`scripts/ops/verify/install-self-use-eval.sh`).
