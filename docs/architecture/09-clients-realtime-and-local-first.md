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
- **Antigravity quota surfaces (`apps/nsh/src/lib/quota-ensure.ts`, `store/app-store/quota-ensure.ts`, `lib/tray-status.ts`, `lib/accounts.ts`)**: Settings Models, the sidebar device drill-down (`place-popover-accounts`) and the macOS `TrayPopover` render cached quota bars immediately and never call `agy` directly. They request freshness via `POST /accounts/quota/ensure-fresh` through one shared gate: panel opens coalesce to one request per 30s, foreground re-entry requires a visible quota surface and a 10-minute gap, and only manual top-level refresh bypasses coalescing (runner cooldowns and the 10-minute gate still apply on the runner, see [06](./06-models-accounts-and-routing.md)). Per-account manual refresh icon rows are removed; `AccountStatusTag` (`components/AccountParts.tsx`, fixed `h-4` inline pill on the title row) labels only live exhaustion (`accountQuotaExhaustedNow`) or auth trouble (`accountQuotaStatusTagKey`: `expired` / `needs-sign-in` / `signed-out` / `logged-out`), never expired-cache `limited` accounts or accounts that still have remaining windows, and never adds a subtitle row to the card body. Redundant `sidebar.signedIn` (`已登录`) / `sidebar.accountFallback` subtitles are removed from the sidebar drill-down (`plan` renders as an inline neutral pill beside the account name), and the old separate `QuotaPending` line is folded into `QuotaSyncingBlock`. `QuotaSyncingBlock` (a `Spinner` + `ShimmerText` (`accountParts.quotaSyncing`) label beside breathing `Skeleton` bars aligned to `QuotaRow` columns) is the `syncing` branch inside the shared fixed-height slot described below. The tray renders Antigravity weekly remaining from non-expired weekly windows (`trayStatus.weeklyLeft`) or `trayStatus.syncing` when all cached windows have elapsed.
- **Fixed quota slot geometry & zero-layout-shift state machine (`apps/nsh/src/lib/accounts.ts` `accountQuotaBodyModel`, `components/AccountParts.tsx` `AccountQuotaBodyContent`)**: All quota slot dimensions come from one numeric constant source (`QUOTA_ROW_HEIGHT_PX = 18`, `QUOTA_STACK_GAP_PX = 4`, `QUOTA_BODY_MODELS_HEIGHT_PX = 40` in Settings Models, `QUOTA_BODY_SIDEBAR_HEIGHT_PX = 36` in the sidebar drill-down). Both `ModelsSection.tsx` (`account-quota-body-<id>`) and `Sidebar.tsx` (`sidebar-account-quota-<id>`) render a permanently mounted container with an explicit pixel `height` (`gap-1` inner gap in Models, none in the sidebar) and delegate its body to the single shared component `AccountQuotaBodyContent`, which switches over the mutually exclusive discriminated union returned by `accountQuotaBodyModel(account, supportsQuota, now)` and never unmounts its outer container on state transitions. It has exactly four branches: `unsupported` (`!supportsQuota`, row 0 muted `models.quotaUnsupported` plus an 18px spacer in row 1, and no extra subtitle under the card header), `syncing` (any non-auth-trouble account with no non-expired `quotaLines`, including `unknown` or unprobed/expired-cache states, rendering `QuotaSyncingBlock` sized to the same two-row box), `auth` (auth-trouble states `expired`/`needs-sign-in`/`signed-out`/`logged-out` with no non-expired windows, rendering an inline `models.actionRelogin` text `Button` (`testID` `account-quota-relogin-<id>`, calls `beginAccountLogin`, no fake probing spinner) in 18px row 0 and muted `accountParts.quotaReauthHint` in 18px row 1), and `rows` (at least one non-expired window, rendered as two `shrink-0` 18px slots). In `rows`, `slot0` holds the first non-weekly short window and `slot1` holds the weekly window (or the second short window when no weekly exists); when the 5h window passes `resetsAt` while weekly remains, `slot0` renders an 18px placeholder spacer so the weekly bar stays anchored in row 1 (`slot1`) rather than jumping up a row. Overflow windows (for example Antigravity dual model groups producing 4 windows) never exceed the two-slot box; all windows (`allLines`) are listed in full (`label: remaining% · countdown`) in the native `NativeTooltip` on hover without extra badges or buttons. Auth trouble that still has non-expired cached windows renders `rows` (keeps cached bars visible) while `AccountStatusTag` shows the inline header auth pill. `showQuotaSyncingPlaceholder` and `quotaLines` keep their existing signatures and behavior for other callers. **Layout-stability verification (`apps/nsh/test/assert-layout-stability.ts`, `AccountQuotaLayoutMatrix.test.tsx`)**: `assertZeroLayoutShift` compares siblings and action buttons across all four geometry dimensions (`x`, `y`, `width`, `height`, 1px default tolerance) so height-only growth with unchanged `y` and horizontal drift are both caught. `AccountQuotaLayoutMatrix.test.tsx` checks permanent slot height (40px card body, 36px sidebar slot), unchanged card height and unchanged downstream sibling geometry across all 81 ordered pairs of 9 representative states, server-pushed `machine_quota` SSE frames driving `scheduleBootstrapRefresh` in the sidebar, and 500 errors / slow bootstrap in-flight overlapped with concurrent SSE pushes. **Explicit boundaries**: `LimitResetRow` (limit-reset redemption action row in `ModelsSection`, rendered only for accounts with redeemable limit resets) sits outside the fixed quota slot and is intentionally left as a separate user action row; HTTP 500 responses on `bootstrap` or `ensure-fresh` do not themselves change slot geometry because quiet bootstrap refresh preserves last-known state on failure (`catch {}`) and layout shifts came from transitions into or between window-row layouts; overlapping bootstrap refreshes are already serialized by the existing single-flight `bootstrapFlight` / `bootstrapAgain` loop in `store/app-store/sessions.ts` (`refreshBootstrapQuiet` / `settleBootstrapFlight`), not by an extra lock here.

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
