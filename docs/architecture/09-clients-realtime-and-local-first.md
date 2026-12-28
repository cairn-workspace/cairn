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
- **This Computer & detached local host (`apps/nsh/src/api/this-computer.ts`, `apps/nsh/native/src/local_host.rs`)**: Reads `desktop-host.runtime.json` (honoring `CAIRN_DESKTOP_DATA_DIR`), validates PID, `/health`, bearer token, and `appDataDir`, and reattaches via `POST /host/attach` so app restarts or upgrades never interrupt active work (`restartPendingOnIdle` defers version swaps while busy; stale runtime files trigger a clean relaunch); explicit `stopThisComputer()` still stops the local host.
- **Host migration (`apps/server/src/services/system/host-migration.ts`, `apps/nsh/src/lib/machine-handoff.ts`)**: Lets users start locally on their desktop and move their data and Runner enrollment to an always-on server later.
- **Self-updater (`apps/nsh/src/lib/app-update.ts`, `apps/nsh/src/store/app-store.ts`)**: Downloads updates in the background and installs on quit unless the user clicks restart; UI never imports `nsh/updater` directly.
- **Offline cache & live link (`apps/nsh/src/lib/offline-cache.ts`, `apps/nsh/src/lib/live-link.ts`)**: Recovers gracefully from network blips and avoids hammering offline servers.
- **Deep links & voice**: `apps/nsh/src/lib/deep-link.ts` handles OAuth callbacks, enrollments, and task routes; `apps/nsh/src/lib/voice-input.ts` wires native dictation.
- **Antigravity quota surfaces (`apps/nsh/src/lib/quota-ensure.ts`, `store/app-store/quota-ensure.ts`, `lib/tray-status.ts`, `lib/accounts.ts`)**: Settings Models, the sidebar device drill-down (`place-popover-accounts`) and the macOS `TrayPopover` render cached quota bars immediately and never call `agy` directly. They request freshness via `POST /accounts/quota/ensure-fresh` through one shared gate: panel opens coalesce to one request per 30s, foreground re-entry requires a visible quota surface and a 10-minute gap, and only manual top-level refresh bypasses coalescing (runner cooldowns and the 10-minute gate still apply on the runner, see [06](./06-models-accounts-and-routing.md)). Per-account manual refresh icon rows are removed; `AccountStatusTag` (`components/AccountParts.tsx`, fixed `h-4` inline pill on the title row) labels only live exhaustion (`accountQuotaExhaustedNow`) or auth trouble (`accountQuotaStatusTagKey`: `expired` / `needs-sign-in` / `signed-out` / `logged-out`), never expired-cache `limited` accounts or accounts that still have remaining windows, and never adds a subtitle row to the card body. Redundant `sidebar.signedIn` (`已登录`) / `sidebar.accountFallback` subtitles are removed from the sidebar drill-down (`plan` renders as an inline neutral pill beside the account name), and the old separate `QuotaPending` line is folded into `QuotaSyncingBlock`. When there are no non-expired `quotaLines` to show and `showQuotaSyncingPlaceholder` is true (all cached windows past `resetsAt`, excluding missing/`ms <= 0` sentinels, or `signed-in` accounts not yet probed; never for non-quota vendors or auth-trouble states), Settings Models and the sidebar render `QuotaSyncingBlock` instead: a `Spinner` + `ShimmerText` (`accountParts.quotaSyncing`) label beside breathing `Skeleton` bars aligned to `QuotaRow` columns, occupying the exact height of two stacked `QuotaRow`s (`gap-1` in Models, zero gap in the sidebar) so syncing-to-loaded and loaded-to-exhausted transitions swap in place without shifting downstream cards (verified with `test/assert-layout-stability.ts` `assertStableAcrossTransition`). Non-quota vendors keep the single muted `models.quotaUnsupported` line. The tray renders Antigravity weekly remaining from non-expired weekly windows (`trayStatus.weeklyLeft`) or `trayStatus.syncing` when all cached windows have elapsed.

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
