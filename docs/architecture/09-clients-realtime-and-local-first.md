# 09. Clients, Realtime Sync & Local-First Experience

Cairn ships one native Rust/TSX desktop client (`apps/nsh`) sharing the same server truth. It renders from one bootstrap snapshot and stays live via realtime invalidation.

## Snapshot + Invalidation Architecture

```mermaid
sequenceDiagram
  participant U as Client (apps/nsh)
  participant S as Control Plane (apps/server)
  participant E as TeamStreamHub (events.ts)

  U->>S: GET /api/bootstrap (initial snapshot)
  S-->>U: Projects, todos, machines, models, auth state
  U->>S: Open SSE / WS with short-lived ticket
  S->>E: Subscribe team stream
  E-->>U: Lightweight invalidation / stream delta events
  U->>S: Refetch affected queries or append transcript rows
```

- **State ownership**: Server responses are truth, `app-store` signals hold client state, and URLs/deep links represent shareable navigation.
- **No direct Runner connections**: Clients reach devices, PTYs, browsers, and git diffs strictly through `apps/server` routes (`apps/server/src/routes/bootstrap.ts`, `conversations.ts`, `todos.ts`, `oar-streams.ts`, `preview.ts`, `remote.ts`).

## Web Client (retired)

The React SPA and Tauri wrapper have been retired in favor of `apps/nsh`.

## Native Client (`apps/nsh`)

- **Architecture**: Rust host crate (`apps/nsh/native`) paired with reactive TSX views (`apps/nsh/App.tsx`, `apps/nsh/src/api/`, `apps/nsh/src/lib/`, `apps/nsh/src/store/`).
- **This Computer & detached local host (`apps/nsh/src/api/this-computer.ts`, `apps/nsh/native/src/local_host.rs`, `apps/nsh/native/src/local_host_runtime.rs`)**: Reads `desktop-host.runtime.json` (honoring `CAIRN_DESKTOP_DATA_DIR`), validates PID, `/health`, bearer token, and `appDataDir`, and reattaches via `POST /host/attach` so app restarts or upgrades never interrupt active work (`restartPendingOnIdle` defers version swaps while busy; stale runtime files trigger a clean relaunch). On Windows, unless you set `CAIRN_NSH_LOCAL_HOST_DIR`, `LocalHost` copies the bundled `<install>/local-host` payload into `<appDataDir>/local-host-runtime/<version>-<bundle-hash>/` (marked by `.materialized`, where `<bundle-hash>` fingerprints `runner/package.json`, `cli.mjs`, and `server/dist/index.mjs` so a new payload never reuses an old build with an unchanged daemon `package.json` version) and launches and reattaches from that directory, keeping the running executable, sidecar working directories (`server`, `runner`), and loaded `.node` DLLs outside `<install>`. Because `entryPath` points into that hash-suffixed folder, a changed local-host payload makes `POST /host/attach` report `restartRecommended` (idle) or `restartPendingOnIdle` (busy) and swap the host once idle. `LocalHost` retires older runtime directories by rename-then-remove only after Windows allows the rename (no running image or working directory inside), so an in-use old runtime is left intact. macOS and Linux run `local-host` directly from the bundled folder. Explicit `stopThisComputer()` stops the local host on every platform.
- **Host migration (`apps/server/src/services/system/host-migration.ts`, `apps/nsh/src/lib/machine-handoff.ts`)**: Lets users start locally on their desktop and move their data and Runner enrollment to an always-on server later.
- **Self-updater (`apps/nsh/src/lib/app-update.ts`, `apps/nsh/src/store/app-store.ts`)**: Downloads updates in the background, stages them with `installOnQuit` (retried on Windows file-lock errors such as `os error 5`/`32` and `EBUSY`/`EACCES`), and swaps the app directory when you quit; clicking restart runs `installAndRestart` with `detachThisComputer()` and retries Windows file locks. UI never imports `nsh/updater` directly. Quit and install hooks detach the local host rather than force-stopping it; on Windows this succeeds without interrupting local work because the local host and its sidecars run outside `<install>` (see **This Computer & detached local host**). **Release & CI guardrails**: `nsh-build.yml` and `nsh-canary.yml` run a `verify-windows-upgrade` job on `windows-latest` (`scripts/release/verify-windows-update-smoke.mjs`) in `release.needs` before any `latest.json` is uploaded. It points an isolated previous-release install at a signed loopback manifest (`127.0.0.1`, real `nsh update-manifest` signature, Range-capable archive server, `url` and `channels` rewritten only on the test copy's `nsh/nsh-updater.json`), exercises both graceful quit-to-install (without `installOnQuit` resolving early counting as pass) and manual UI-triggered `installAndRestart` via UIAutomation (`sidebar-update-btn` / `toast-update-relaunch` or localized restart labels), never force-kills the app to make it quit, and asserts SHA-256 equality with the candidate archive plus a healthy relaunch. When no distinct published N-1 exists it runs `candidate-only` only with a non-empty explicit `--skip-reason`. In PR and merge-queue CI, `cross-os` on `windows-latest` runs `cargo test --manifest-path apps/nsh/native/Cargo.toml --lib` and `nsh test test/app-update.test.ts` and also triggers on `app-update.ts`, `ui-state.ts`, and `app-update.test.ts` changes.
- **Offline cache & live link (`apps/nsh/src/lib/offline-cache.ts`, `apps/nsh/src/lib/live-link.ts`)**: Recovers gracefully from network blips and avoids hammering offline servers.
- **Deep links & voice**: `apps/nsh/src/lib/deep-link.ts` handles OAuth callbacks, enrollments, and task routes; `apps/nsh/src/lib/voice-input.ts` wires native dictation.
- **Unified transcript surfaces & pre-log boundary (`src/components/ConversationOarTranscript.tsx`, `TaskThreadTab.tsx`, `TranscriptOverlays.tsx`)**: Main Coordinator (`ConversationPane`), worker thread (`TaskThreadTab`), and Side Chat (`SideChatTab`) share `OarTranscript` record rows, selection/quote overlays, and `TranscriptScrollAnchor`. `OarTranscript` renders OAR/helper records only; `TaskBeforeLogSection` is always a sibling outside the `isOarView()` gate so tasks without an `oarSessionId` still render `task-before-log` before network settles.
- **Scroll anchoring (`src/lib/transcript-follow.ts`, TLA+ model `docs/tla/runtime/TranscriptScrollAnchor.tla`)**: `TranscriptScrollAnchor` models two modes (`bottom` for Coordinator, `top-of-reply` for worker/helper), holds position across earlier-record prepends and trace toggles, cancels following on user scroll-up, and surfaces `earlierError` with inline retry instead of duplicate `load-earlier` requests.
- **Per-surface model pickers & composer clear reset (`src/components/ConversationComposer.tsx`, `src/store/app-store/models.ts`, `src/ui/composer-editor.tsx`)**: `ConversationPane`, `TaskThreadTab` (`TaskModelPicker` keyed per `todoId` with `execution.modelId` fallback), and `SideChatTab` (`sideChatModelOverrideOf`) use one `ModelPickerControl` family. Programmatic clear after send resets `ComposerEditor` content height back to `LINE_PX` (guarded by IME `composition` state) so main, worker, and side-chat input bars collapse immediately while the send request is still in flight.


## Remote Access Transports

| Mode | Path | Auth Mechanism |
|---|---|---|
| Direct loopback | `http://127.0.0.1:8787` | Owner-uid loopback rules (`SECURITY.md`; disabled when `CAIRN_REQUIRE_TOKEN=1`) |
| Tailscale private tailnet | `tailscale serve` / Unix socket | Verified `Tailscale-User-Login` + `tailscale whois` + CSRF check |
| Zero-LAN WebRTC | `apps/server/src/routes/remote.ts` | HMAC-authenticated signaling room + DTLS DataChannel encryption |
| Reverse proxy / HTTPS | `infra/compose/Caddyfile` | Owner password session, one-time pairing code, or Bearer token |

## Related Decisions

- [01. System Overview & Deployment Topology](./01-system-overview.md)
- [Tailscale mobile deployment guide](../deploy/tailscale-mobile.md)
