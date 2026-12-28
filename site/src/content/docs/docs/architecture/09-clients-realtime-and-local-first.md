---
title: "09. Clients, Realtime Sync & Local-First Experience"
description: "Cairn ships one native Rust/TSX desktop client (apps/nsh) sharing the same server truth. It renders from one bootstrap snapshot and stays live via realtime i..."
---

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
- **This Computer (`apps/nsh/src/api/this-computer.ts`)**: Starts and stops the local embedded server or local Runner when `runsTasksHere` is enabled; quit and sign-out clean it up.
- **Host migration (`apps/server/src/services/system/host-migration.ts`, `apps/nsh/src/lib/machine-handoff.ts`)**: Lets users start locally on their desktop and move their data and Runner enrollment to an always-on server later.
- **Self-updater (`apps/nsh/src/lib/app-update.ts`, `apps/nsh/src/store/app-store.ts`)**: Downloads updates in the background and installs on quit unless the user clicks restart; UI never imports `nsh/updater` directly.
- **Offline cache & live link (`apps/nsh/src/lib/offline-cache.ts`, `apps/nsh/src/lib/live-link.ts`)**: Recovers gracefully from network blips and avoids hammering offline servers.
- **Deep links & voice**: `apps/nsh/src/lib/deep-link.ts` handles OAuth callbacks, enrollments, and task routes; `apps/nsh/src/lib/voice-input.ts` wires native dictation.
- **Antigravity quota surfaces (`apps/nsh/src/lib/quota-ensure.ts`, `store/app-store/quota-ensure.ts`, `lib/tray-status.ts`, `lib/accounts.ts`)**: Settings Models, the sidebar device drill-down (`place-popover-accounts`) and the macOS `TrayPopover` render cached quota bars immediately and never call `agy` directly. They request freshness via `POST /accounts/quota/ensure-fresh` through one shared gate: panel opens coalesce to one request per 30s, foreground re-entry requires a visible quota surface and a 10-minute gap, and only manual top-level refresh bypasses coalescing (runner cooldowns and the 10-minute gate still apply on the runner, see [06](/docs/architecture/06-models-accounts-and-routing/)). Per-account manual refresh icon rows are removed; `AccountStatusTag` (`components/AccountParts.tsx`, fixed `h-4` inline pill on the title row) labels only live exhaustion (`accountQuotaExhaustedNow`) or auth trouble (`accountQuotaStatusTagKey`: `expired` / `needs-sign-in` / `signed-out` / `logged-out`), never expired-cache `limited` accounts or accounts that still have remaining windows, and never adds a subtitle row to the card body. Redundant `sidebar.signedIn` (`已登录`) / `sidebar.accountFallback` subtitles are removed from the sidebar drill-down (`plan` renders as an inline neutral pill beside the account name), and the old separate `QuotaPending` line is folded into `QuotaSyncingBlock`. `QuotaSyncingBlock` (a `Spinner` + `ShimmerText` (`accountParts.quotaSyncing`) label beside breathing `Skeleton` bars aligned to `QuotaRow` columns) is the `syncing` branch inside the shared fixed-height slot described below. The tray renders Antigravity weekly remaining from non-expired weekly windows (`trayStatus.weeklyLeft`) or `trayStatus.syncing` when all cached windows have elapsed.
- **Schema-keyed semantic quota slots & zero-layout-shift state machine (`apps/nsh/src/lib/accounts.ts` `accountQuotaBodyModel` / `accountQuotaSlotCount` / `accountQuotaBodyHeightPx`, `components/AccountParts.tsx` `AccountQuotaBodyContent`)**: Slot count and slot positions are a pure function of the provider's quota schema, never of runtime response array length, order, or expiry filtering (following pigeonhole logic, Antigravity's 4 independent window facts cannot fit losslessly into 2 window slots, so fixed-2-window slots were replaced by schema-sized semantic slots). Antigravity accounts (detected via `vendor === "antigravity"` or pool-scoped window ids/names `gemini` / `3p` where `3p` is the shared Claude and GPT pool) always have **4 canonical semantic slots**: slot 0 `Gemini` 5h, slot 1 `Gemini` weekly, slot 2 `Claude/GPT` 5h, slot 3 `Claude/GPT` weekly. Single-pool providers (Claude Code, Codex, etc.) always have **2 semantic slots** (short window, weekly window). Slot height is `QUOTA_ROW_HEIGHT_PX = 18` and inner stack gap is `QUOTA_STACK_GAP_PX = 4` in Settings Models (`accountQuotaBodyHeightPx(N, 4)`: 84px for Antigravity, 40px for single-pool) and gap 0 in the sidebar drill-down (`accountQuotaBodyHeightPx(N, 0)`: 72px vs 36px); `ModelsSection.tsx` (`account-quota-body-<id>`) and `Sidebar.tsx` (`sidebar-account-quota-<id>`) compute their explicit pixel container `height` from `accountQuotaBodyHeightPx(accountQuotaSlotCount(account, vendor), gap)` and never unmount that container. All four mutually exclusive branches of `accountQuotaBodyModel` fill exactly `slotCount` rows inside that box: `unsupported` (row 0 `models.quotaUnsupported` + remaining blank rows), `syncing` (non-auth account with zero non-expired windows renders `QuotaSyncingBlock` with `rows = slotCount` skeleton rows), `auth` (`expired`/`needs-sign-in`/`signed-out`/`logged-out` with no non-expired windows renders row 0 `models.actionRelogin` text `Button` + row 1 `accountParts.quotaReauthHint` + remaining blank rows), and `rows` (renders `slots` rows). In dual-pool `rows`, assignment is deterministic multi-pass: pass 1 matches `(pool, period)` identity (`fiveHour` falls back to another period in the same pool) and stamps the canonical label (`Gemini · 5 小时` etc.) so labels are identical whether live or placeholder; pass 2 places live windows lacking pool metadata into matching-period unfilled slots in stable id-sorted order so no live window is ever dropped into tooltip-only. Expired or missing windows render a same-geometry placeholder row in their own slot (label unchanged, empty track bar, muted `—` instead of a misleading `0%` exhaustion readout), keeping all live weekly and sibling-pool windows anchored in place. `rows` children are keyed by **slot index** (never by window line id) so transitions update rows in place. `QuotaRow` and `QuotaPlaceholderRow` use a non-shrinking left label (`shrink-0`, full text without ellipsis) and an `ml-auto` fixed-width right group (`barWidth` progress track + `w-[46px]` tabular-nums percentage + `w-[58px]` countdown) so numeric columns stay pixel-aligned across rows without hardcoded label widths. `allLines` (all live windows) feeds the hover `NativeTooltip` only as supplementary detail, never as the sole place a window appears. `showQuotaSyncingPlaceholder` and `quotaLines` keep their existing signatures; `quotaLines` returns non-expired windows only (`hasResetPassed` filters `resetsAt` with `0 < ms <= now`, keeping the `1970` epoch sentinel) so stale expired caches never render a misleading `0%` countdown row. **Layout-stability verification (`apps/nsh/test/assert-layout-stability.ts`, `AccountQuotaLayoutMatrix.test.tsx`, `AccountQuotaPoolVisibility.test.tsx`)**: `assertZeroLayoutShift` compares siblings and action buttons across all four geometry dimensions (`x`, `y`, `width`, `height`, 1px default tolerance). `AccountQuotaLayoutMatrix.test.tsx` verifies schema-sized body height, unchanged card height and unchanged downstream sibling geometry across all 81 ordered pairs of 9 representative states, sidebar `machine_quota` SSE push transitions, and 500 / slow-bootstrap in-flight overlapped with concurrent SSE pushes. `AccountQuotaPoolVisibility.test.tsx` verifies per-slot label and value mapping on real AppKit for scrambled 4-window payloads, both 5h windows expiring simultaneously, asymmetric pool subsets, and sidebar SSE updates, plus non-overflow bounds. **Explicit boundaries**: `LimitResetRow` (limit-reset redemption action row in `ModelsSection`, rendered only for accounts with redeemable limit resets) sits outside the fixed quota slot and is intentionally left as a separate user action row; HTTP 500 responses on `bootstrap` or `ensure-fresh` do not themselves change slot geometry because quiet bootstrap refresh preserves last-known state on failure (`catch {}`); overlapping bootstrap refreshes are already serialized by the existing single-flight `bootstrapFlight` / `bootstrapAgain` loop in `store/app-store/sessions.ts` (`refreshBootstrapQuiet` / `settleBootstrapFlight`).

## Remote Access Transports

| Mode | Path | Auth Mechanism |
|---|---|---|
| Direct loopback | `http://127.0.0.1:8787` | Owner-uid loopback rules (`SECURITY.md`; disabled when `CAIRN_REQUIRE_TOKEN=1`) |
| Tailscale private tailnet | `tailscale serve` / Unix socket | Verified `Tailscale-User-Login` + `tailscale whois` + CSRF check |
| Zero-LAN WebRTC | `apps/server/src/routes/remote.ts` | HMAC-authenticated signaling room + DTLS DataChannel encryption |
| Reverse proxy / HTTPS | `infra/compose/Caddyfile` | Owner password session, one-time pairing code, or Bearer token |

## Related Decisions

- [01. System Overview & Deployment Topology](/docs/architecture/01-system-overview/)
- [Tailscale mobile deployment guide](https://github.com/cairn-workspace/cairn/blob/main/docs/deploy/tailscale-mobile.md)
