# Daemon/runner rules

Invariants for `apps/daemon` (outbound execution plane). Update this file in the same change that alters any contract below.

## Runtime seam and stream durability

- Workers and ACP adapters extend `apps/daemon/src/runtime/oar/` and `packages/oar-runtime/` (ACP under `packages/oar-runtime/src/acp/`), enforced as the single adapter seam by `scripts/gates/oar-boundary-gate.mjs`.
- Spawn Node only via `nodeExecPath()` (`@cairn/shared/node-exec-path`), enforced by `packages/shared/test/no-raw-exec-path.test.ts`.
- The unacked-record spool (`apps/daemon/src/runtime/oar/lifecycle-store.ts`) is append-only; `takeOarSeq` is the sole allocator of epoch-local `oarSeq`s; acks use `ackThroughOarSeq`; restart replays the dispatched epoch's spool even before the first ack. The runner lock records pid + start token and the supervisor waits for a live holder to exit.

## Workspaces, Git safety, and helpers

- Active repo worktrees receive disjoint loopback port blocks from `WorkspacePortAllocator` (`apps/daemon/src/workspace-port-allocator.ts`) and release them on exit, reclaim, or dispose.
- A project without a repository keeps its files in `<home>/projects/<projectId>` (`prepareProjectFolder`), outside the workspaces that are reclaimed; work without a project gets a scratch folder per session (`workspace-reclaim.test.ts`). While that computer is offline the server refuses the project's next task until the user chooses (`project-folder.test.ts`).
- `TaskApps` (`apps/daemon/src/task-apps.ts`) owns the web apps the owner tries: one process tree per task, a port block of its own, 30 minutes without a `machine.app.keep` ends it, and stop, reclaim and dispose leave no process (`task-apps.test.ts`). A running app defers a self-update.
- Base branches move only during a ship turn via `apps/daemon/src/base-branch-guard.ts`. Custom ship verdicts outlive the worker turn via `scripts/ops/landing/ship-outcome.mjs` (`s133-task-ship.test.ts`).
- Published task branch tips are leased at `refs/cairn/published/<branch>` (`readPublishedTip` / `recordPublishedTip` in `apps/daemon/src/git.ts`) so rewrites publish with `--force-with-lease` pinned to that SHA while foreign advances rebase or park.
- Per-session remote Git / `gh` credentials come from `OarSessionGitCredential` (`apps/daemon/src/oar-git-credential.ts`, `apps/daemon/src/machine-oar-runner.ts`, `apps/daemon/src/oar-git-receipt.ts`, `apps/daemon/test/oar-git-credential.test.ts`), refreshed on 401/expiry and disposed at epoch end. `packages/shared/src/node/shell-env.ts` tombstones host `CAIRN_*` env vars while allowing runner-owned credential, task title, helper lineage, and port-block keys.
- Helpers run in the worker process (depth 1 in `HelperCrewManager`), uploaded via `apps/daemon/src/runtime/oar/helper-upload.ts` under server-owned concurrency/FIFO (`registerHelperWithServer` / `waitForHelperSlotOnServer`) with restart backfill from `<home>/oar/helper-spool/` (`backfillHelperSpools`).

## Self-update, skills, MCP, and accounts

- Drain holds new turns (`holdNewWork`, presence `held`); self-update state changes only through `updateSelfUpdateState` (`RUNNER_VERSION_FAILURE_BLOCK_COUNT`). Launcher (`self-update-shim.ts`) and supervisor (`self-update-bootstrap.ts`) communicate over `BOOTSTRAP_PROTOCOL`, frozen by `self-update-bootstrap-handoff.test.ts`.
- Canonical skills and instructions live at `~/.agents/skills` and `~/.agents/AGENTS.md` and symlink into harness roots. Skill deletions go through `removeSkillEntryInRoot` (`apps/daemon/test/skills-delete-everywhere.test.ts`). Each runner probes stdio MCP servers in the background (`mcp-checks.ts`, `packages/oar-runtime/test/mcp-every-harness.test.ts` over `OAR_HARNESS_CATALOG`).
- Per-account directories under `~/.cairn/accounts/<vendor>/<accountId>` isolate auth credentials while keeping synced global skills/instructions and shared resumable conversation history visible. Removing a synced account (`account-sync-agent.ts`, `apps/daemon/test/account-sync-agent.test.ts`) removes only the local copy; other accounts use vendor logout via `ACCOUNT_VENDORS_WITH_RUNNER_LOGOUT` when removed everywhere or as a host login (`apps/daemon/test/account-removal-signs-out.test.ts`).
- Doubao is runner-only (`isRunnerOnlyAccountVendor`, `OAR_DOUBAO_BIN` / `installManagedRuntime('doubao')`), refreshing the ACP catalog on install, sign-in, or removal. Runner-only vendors report models via ACP rather than `runtimes[].models`, so `presenceProbeIncomplete` excludes them from model-completeness retries.
- Host-login probes treat deterministic terminal installation states (`not_found`, `unsupported`, `unavailable`, `dependency_missing`) and runtimes without an auth probe as `signedOut` without retrying; unclear probes back off via `HOST_LOGIN_RETRY_DELAYS_MS` (`[30s, 120s, 600s]`) and pause until refresh, login, sign-out, or explicit account action (`apps/daemon/test/runner-accounts-host-login.test.ts`).
- Provider discovery follows `getpaseo/paseo` catalog cache and staggered refresh, and OAR capabilities are enforced by contract tests.

## Permissions, desktop bridge, and outside usage

- Host browser/desktop control lives under `apps/daemon/src/browser/` and `apps/daemon/src/backend/` behind host-permission guards.
- `src/live-acts.ts` tells whoever watches the live view what the agent does as a kind and a place; typed text, keys and secrets stay in the runner (`test/agent-browser-stream.test.ts`, `test/desktop-acts.test.ts`). A browser's acts travel in its own stream and the client draws Cairn's pointer from them; a desktop's travel in a screen channel of kind `acts` (`src/desktop/desktop-acts.ts`), and the client adds only the mark, because cua draws the arrow into the picture.
- `CairnPointer` (`apps/daemon/src/desktop/cairn-pointer.ts`) is the only place that picks cua's pointer: it installs the bundled theme once per driver connection and selects it before a session's first action, and a failure never blocks the action (`apps/daemon/test/cua-cairn-pointer.test.ts`).
- `@cairn/shared/client-host/*` defines desktop-host contracts exposed by `apps/daemon/src/desktop-host/service.ts` as a loopback bearer-token HTTP/SSE bridge (`cairn-runner desktop-host`), rejecting browser `Origin` headers with `403`.
- The native app starts it with `--local` (`apps/nsh/native/src/local_host.rs`): it then serves this computer's own server and Runner and leaves the active host saved on disk alone. `POST /host/remote-runner` runs this computer's Runner for a remote server from its own home (`REMOTE_RUNNER_SUBDIR`), so the local Runner's identity stays intact. One app at a time owns the data directory (the runner lock), and the whole tree ends with the app through `CAIRN_PARENT_PID`.
- `packages/oar-runtime/src/usage/outside-usage.ts` runs only via the hidden lowest-priority `usage-scan` command, excludes runner-owned dirs, and reports daily totals only (`packages/oar-runtime/test/outside-usage.test.ts`).
