# Daemon/runner rules

This file is read before editing anything under `apps/daemon`. It merges the former
architecture notes for machines and runtimes; keep it current in the same change
that alters the behavior it describes.

## Machines and runners

A machine is a computer enrolled with the control plane. A runner is the daemon process on that machine that accepts work. The distinction matters: a machine may be online while its runner is starting, updating, draining or unable to accept a particular task.

## Enrollment and identity

Enrollment creates machine credentials and registers capabilities with `apps/server`. Treat machine tokens as secrets. Re-enrollment or host migration must avoid confusing two runner identities on the same central server.

The machine registry should expose enough truth for routing and UI:

- online/offline/starting/updating state,
- host platform and important capabilities,
- runner version/build,
- last seen/heartbeat,
- whether the machine can accept new work.

## Connectivity

Runners connect outward to the server. Do not require inbound ports on user machines. The connection must handle reconnects, duplicate delivery and server restarts without losing externally visible task state.

The unacked-record spool (`apps/daemon/src/runtime/oar/lifecycle-store.ts`) is append-only: per-event cost is proportional to the event, never to the buffer, so a long server outage cannot starve the event loop. The run's final status report removes the spool; the only other cleanup is the empty-buffer trim. A runner whose home lock is held waits for the holder to exit and, if it never does, exits non-zero so the service manager retries.

Offline work is not running work. If the target machine is offline, the task should be visibly parked/queued rather than silently pretending progress.

## Workspaces

Repository execution happens in isolated worktrees or task-specific workspaces. The runner owns setup, cleanup, disk guards and branch naming. A workspace that may be referenced by downstream work must not be garbage-collected early.

Each active repo worktree session receives a disjoint loopback port block from `WorkspacePortAllocator` (`apps/daemon/src/workspace-port-allocator.ts`, exporting `PORT`, `VITE_PORT`, `CAIRN_PORT_BASE`, `CAIRN_PORT_END`, `CAIRN_PORT_RANGE`) and releases its slot on session exit, workspace reclaim, or runner disposal so concurrent worktrees on one runner do not collide on default dev ports.

The base branch moves only in a ship turn. The source of truth is the `ship` spec on the server's worker event; `apps/daemon/src/base-branch-guard.ts` turns it into a per-session grant that Cairn-managed git hooks (`pre-push`, `reference-transaction`, forwarded through git config env entries in the worker env, chaining to the repo's own hooks) check. Every worker git command is guarded, including the owner checkout of a local project; the runner's own git calls and processes without the worker env (lane landing) are not.

Local merge and git helpers in `apps/daemon` are operational code paths, not suggestions; changes there affect landing safety and need focused tests.

A custom ship command's verdict comes from the command itself, not from the end of the worker's turn. `scripts/ops/landing/ship-outcome.mjs` writes a running marker (pid) into the git dir at start and the exit code at the end; the turn-end git receipt waits while that pid lives, then reports the recorded result (`s133-task-ship.test.ts`, "outlives the turn").

Each runner records the last commit SHA it published or checked out from the remote for a task branch under `refs/cairn/published/<branch>` (`readPublishedTip` and `recordPublishedTip` in `apps/daemon/src/git.ts`). When a follow-up turn rewrites local task-branch history (`git commit --amend`, `git rebase`, or commit-hygiene repair) while the remote task branch still points at that recorded lease SHA, `WorkspaceManager` treats the remote tip as superseded rather than rebasing the rewrite onto its own predecessor, and publication updates the remote atomically with `--force-with-lease` pinned to that exact SHA. If the remote tip differs from the recorded lease SHA, another actor advanced the branch and normal rebase-or-park protection applies; non-task branches never record a lease or use `--force-with-lease`.

The control plane is the single source of truth for worker remote Git and `gh` credentials: before preparing a repo workspace or running a worker ship/receipt git call, `apps/daemon/src/machine-oar-runner.ts` opens a per-session `OarSessionGitCredential` (`apps/daemon/src/oar-git-credential.ts`) from `/api/machine/oar/credential`, feeds file-backed `gitCredentialEnv` (`CAIRN_GIT_CRED_FILE` + cleared inherited git credential helpers) and HTTPS `GH_CONFIG_DIR` into workspace prepare, worker env (chained with `baseBranchGuardEnv`), and `apps/daemon/src/oar-git-receipt.ts`, refreshes automatically on HTTP 401 or expiry, and disposes the directory when the epoch ends (`apps/daemon/test/oar-git-credential.test.ts`).

`packages/shared/src/node/shell-env.ts` tombstones all host `CAIRN_*` environment variables while explicitly allowing runner-owned file-backed Git credential (`CAIRN_GIT_CRED_FILE`, `CAIRN_GIT_CRED_PROTOCOL`, `CAIRN_GIT_CRED_HOST`, `CAIRN_GIT_CRED_USERNAME`), task title (`CAIRN_TASK_TITLE`), helper lineage (`CAIRN_HELPER_DEPTH`, `CAIRN_PARENT_SESSION_ID`, `CAIRN_SHARED_READONLY_HELPER`), and worktree port block (`CAIRN_PORT_BASE`, `CAIRN_PORT_END`, `CAIRN_PORT_RANGE`) keys passed in `extraEnv` so OAR worker shells can run authenticated `git push` without exposing daemon secrets or plaintext password variables.

A helper (`call_helper`) runs in its worker's process and is registered and uploaded as a session of its own by `apps/daemon/src/runtime/oar/helper-upload.ts`, through the same append and status routes as a worker. Depth stays capped at 1 in `HelperCrewManager`, while the server alone decides the concurrency limit and FIFO queueing (`registerHelperWithServer` / `waitForHelperSlotOnServer`; `HelperCrewManager` removes the local `maxRunning` cap). Unacked helper records are spooled to `<home>/oar/helper-spool/` and backfilled on runner restart (`backfillHelperSpools`) without loss or duplicates. Upload trouble never stops a helper; the server closing its session does.

## Self-update and lifecycle

Runner self-update must drain or preserve active sessions deliberately. A machine that is updating should report that state, avoid accepting incompatible new work, and restart through the platform service path (`runner-launch-agent`/service modules). While draining, new worker turns are held (`holdNewWork`, reported in presence `held`) so the in-flight count only falls; the server redispatches them to the new boot, and a drain deferral releases them. Process cleanup must use the process-tree helpers.

The self-update state file is shared by the bootstrap and the runner it supervises: change it only through `updateSelfUpdateState`. A version is blocked only after repeated failures of the version itself (`RUNNER_VERSION_FAILURE_BLOCK_COUNT`); a missing node binary at spawn is never a version failure, and the pre-boot deadline counts only time the bootstrap observed the child running.

The installed base is a launcher (`self-update-shim.ts`) and never changes by self-update; everything that decides which runner version runs is a supervisor (`self-update-bootstrap.ts`) that the launcher takes from the pending or active slot whose entry file answers `--bootstrap-protocol` with `BOOTSTRAP_PROTOCOL` (the launcher asks the slot itself, so capability never depends on which version staged it), so a bootstrap fix ships in the next release. The launcher is the only writer of the bootstrap record (confirmed bootstrap, blocked bootstraps); a new supervisor is confirmed only when it writes its healthy marker for its attempt, and a supervisor that dies, reports exit 77 or misses `BOOTSTRAP_CONFIRM_DEADLINE_MS` is blocked and the previous confirmed one (else the built-in one) runs. Exit 76 means "re-pick the bootstrap". The contract (env names, exit codes, file names, slot layout) is frozen by `self-update-bootstrap-handoff.test.ts`; changing it needs a new `BOOTSTRAP_PROTOCOL`, never an edit in place.

## Computer and browser access

`apps/daemon/src/browser/` and `apps/daemon/src/backend/` provide browser automation and managed browser/desktop integration. These capabilities are gated by host permissions and platform support. Foreground control is especially sensitive: use the existing permission guards and never bypass them because a test or demo is inconvenient.

## Cross-platform truth

Linux headless runners, macOS desktops and laptops do not have identical behavior. Keep capability checks runtime-driven rather than inferring from hostnames.

## Canonical skills, MCP, instructions and per-account isolation

The server owns the team's desired skills, MCP servers and global instructions. Each runner materializes one canonical copy of skills and instructions on disk (`~/.agents/skills` and `~/.agents/AGENTS.md`) and symlinks it into every installed harness's default home location.

Cairn manages every skill, including folders the user made: import turns the real folder in a harness root into a link to the store (the sync cycle uploads the local content first, then converges to whatever the server holds; a differing folder reports 「本机副本已并入 Cairn」), and deleting a skill removes the store copy, every link and any real folder at that slug in every harness root, on every runner.  Computed deletes go through `removeSkillEntryInRoot` (valid slug, direct child of a skill root); a failed removal stays in the sync manifest and is retried. `apps/daemon/test/skills-delete-everywhere.test.ts` holds this.

Per-account directories under `~/.cairn/accounts/<vendor>/<accountId>` exist solely to isolate authentication credentials across multiple logins on one runner. Any per-account environment override that redirects a harness away from its default home must preserve the full non-credential surface:

- authentication tokens and login state stay strictly isolated per account;
- synced global skills and global instruction files remain visible inside every isolated account environment;
- conversation history directories are shared across accounts on the same runner wherever the runtime stores resumable per-session files, so mid-task account switches can resume in place;
- removing an account unlinks its symlinks and deletes its private credentials without touching canonical or shared targets.

A synced account (`account-sync-agent.ts`) shares one credential across runners: a copied Devin or OpenCode login is the same credential on every runner, and synced Claude runners launch with the one setup-token the authorizing runner keeps in `share-token`, apart from that runner's own login. Removing a synced account from one runner deletes only that runner's copy and never signs out or revokes the shared credential; `apps/daemon/test/account-sync-agent.test.ts` (removing a synced account from one runner) holds this for every vendor `ACCOUNT_COPY_MODE` copies, with fake vendors whose logout revokes what it finds stored.

Any other account is signed out through the vendor's own logout (the OAR runtime's `logout` hook, with that account's environment) only when the removal reaches past this runner's copy: for a host login (the terminal login Cairn imported, and CodeBuddy's one login per runner) on any removal, and for every other account only when the server's delete event carries `everywhere`, which it sends only for 从全部执行机移除. Removing from one runner otherwise deletes that runner's account directory and nothing else. `ACCOUNT_VENDORS_WITH_RUNNER_LOGOUT` in `packages/shared` is the source the web confirm text reads; `apps/daemon/test/account-removal-signs-out.test.ts` holds it equal to the runtimes that have a logout, minus the vendors whose login is copied between runners, and holds the one-runner and every-runner cases apart. A host-login sign-out that fails keeps the account, and the runner answers the server's change request with that refusal, so the owner never sees it removed.

Doubao is a runner-only account vendor (`isRunnerOnlyAccountVendor`): it signs in once per OS user through the CLI's own login store (on Linux `~/.local/share/doubao_cli`), so its accounts carry no per-account environment or directory surface, and it still runs as the ACP agent. The Doubao CLI is a managed runtime like the OAR harnesses: `@cairn/oar-runtime`'s `doubaoRuntime` resolves only the Cairn-installed binary (`OAR_DOUBAO_BIN`, else `~/.local/bin/doubao` from `npm install -g --prefix ~/.local`; never PATH), installs through `installManagedRuntime('doubao')`, and supplies `installation`, `authStatus` (`auth status --verify`), phone-scan `login` (`login --qr=png`, QR PNG relayed as the `scan` login state) and `logout`; a runner without it reports an installable `not_found` inventory entry and no doubao slot. The ACP auto-detect preset spawns that same resolved path. A Doubao install, sign-in or removal re-probes the ACP catalog through the presence collector's `refresh` so its models follow. Any managed install, harness repair, or a runtime probe whose `authState` differs from the last presence marks the cached account probe dirty and queues another presence, so a runtime that just appeared, or a login that ended or began outside Cairn, reports its account state at once instead of after `ACCOUNT_REFRESH_MS` (`runtime-install-refreshes-accounts.test.ts`); `installManagedRuntime` joins a second request for a runtime that is still installing instead of starting another `npm install`. `doubao-account-runtime.test.ts` and `packages/oar-runtime/test/doubao-managed-runtime.test.ts` lock this.

## MCP servers

The server's MCP list (已接入) is the one source, and every entry in it is global: each worker session on every runner and every harness receives it through the `cairn` bridge, and nothing else. Stdio servers run as children of the session on its runner: their tools are listed from the server's cached catalog, the process starts on the first call and starts again on the next call after it exits. Runners never write MCP entries into host harness config, and account dirs carry none (`accountEnvFor` strips them); host config files belong to the user. Discovery reports every host entry on each sync; the server keeps them per runner as 本机配置, and only the owner's 导入 adds one to the list, so a deleted server stays deleted. A stdio command is a launcher (npx, uvx, …) or a Cairn-managed program; `mcp-programs.ts` resolves a managed program such as `cua-driver` to this runner's own copy, whatever path the entry names.

Each runner checks every stdio server itself in the background (start, list tools, stop; `mcp-checks.ts`) and reports per-runner availability and the tool catalog through the next sync; the server derives the status from those reports. `packages/oar-runtime/test/mcp-every-harness.test.ts` walks every harness in `OAR_HARNESS_CATALOG` and holds this.

## Agent runtimes

Cairn has two agent roles with different runtime needs.

## Coordinator

The Coordinator is the personal-assistant loop in `apps/server/src/services/coordinator/`. It is always available to the owner, uses the configured model providers, and is responsible for conversation, memory, schedules, lightweight direct tools and deciding when work should become a task. It is not a code runner: heavy repository execution belongs on the execution plane.

Coordinator-facing behavior should be implemented as explicit server services/tools. Do not shell out to arbitrary host commands from the Coordinator path.

## Workers

Workers execute tasks in `apps/daemon`. The daemon prepares a workspace, constructs the runtime environment, starts the selected agent runtime, relays input/output, watches completion, and handles stop/steer/resume behavior. The runner is responsible for process-tree cleanup and for preserving enough session identity to resume or inspect a run.

The current worker implementation uses the OAR runtime seam in `apps/daemon/src/runtime/oar/`; the ACP implementation lives in `packages/oar-runtime/src/acp/` and is wired into presence probing, worker execution, and coordinator sessions. Extend the seam instead of adding another one-off runtime path; the migration context lives in `docs/oar-vnext.md`.

## Runtime adapter contract

A runtime adapter should expose a small contract rather than leaking CLI-specific behavior through the product:

- install/auth/capability discovery,
- model selection,
- session start and resume,
- structured event stream,
- user input/steering/queueing,
- approval and question handling,
- abort/dispose and process cleanup,
- token/quota/error classification where available.

CLI-specific details belong inside the adapter. Product code should consume normalized states such as running, waiting for approval, needs input, rate limited, failed and completed.

## Steering and control

User input while a worker is busy must have one well-defined behavior per runtime:

- steer/interrupt when the runtime supports it,
- queue when it does not,
- stop/abort through the runner control path.

The UI and server should not invent divergent meanings for these actions. If a capability is unavailable, hide or explain the action instead of pretending it worked.

## Reliability expectations

- Runner reconnects must not duplicate externally visible work.
- Process termination must include child processes, not only the top-level CLI.
- Rate limits and auth failures are user-visible states, not stack traces.
- Resume is a runtime capability; where unsupported, start a clearly marked new session rather than fabricating continuity.
- Runtime tests should use recorded/fake harnesses in unit tests and real provider smoke only in explicitly marked integration paths.

Spawn node only through `nodeExecPath()` (`@cairn/shared/node-exec-path`), never the raw Node exec-path property: a package-manager upgrade deletes the versioned binary the process resolved to. `packages/shared/test/no-raw-exec-path.test.ts` enforces it.

## Usage outside Cairn

`packages/oar-runtime/src/usage/outside-usage.ts` is the only reader of what this machine's own Claude Code, Codex, OpenCode and Antigravity recorded. The runner runs it as the hidden `usage-scan` command in its own lowest-priority process, never in the runner's event loop, leaves out every run under the runner's own directories, and reports only daily totals per tool, model and project name: full paths and conversation content never leave the machine (`packages/oar-runtime/test/outside-usage.test.ts`).

## Worker stream durability

- The OAR lifecycle (`takeOarSeq`) is the only allocator of epoch-local oarSeqs; the record pump and the unacked spool both take theirs from it, and a restart resumes above every oarSeq still in the spool.
- Acks go by the runner's own key (`ackThroughOarSeq`); the server's global sequence also counts server-owned records and never selects what to drop.
- A spool belongs to its epoch, not to the snapshot: a restart replays the spool's records for the dispatched epoch even before the first ack.
- The runner lock names the holder's pid and start token; a pid the OS recycled is not a holder. The supervisor waits for a live holder to exit instead of stopping.

## Desktop host bridge

- `@cairn/shared/client-host/*` is the single source of truth for sidecar lifecycle, host switching, keep-awake, presence, mDNS discovery, tray state, Keychain unlock, and notification delivery-failed contracts. `apps/daemon/src/desktop-host/service.ts` exposes those contracts as an authenticated loopback-only HTTP/SSE bridge (`cairn desktop-host`) for QuickJS native desktop clients, with bearer token stored in the 0o600 runtime file and browser `Origin` headers rejected with `403`.
