# apps/native contract for native screens

Stable surface. Change it only with a note to the coordinator.

## Slots (where a native screen mounts)

- `src/core/routes.ts` — `registerNativeRoute({ pattern, render })`. A path that matches a registered pattern (exact, or `prefix/*`) renders `render()` in the content column; every other path is shown by the web view (mounted only while such a path is open, torn down when the user leaves). Register at module load in `src/App.tsx`.
- `src/slots.ts` — `registerSlot('sidebar' | 'thread' | 'composer', render)`. `src/shell/Shell.tsx` renders the `sidebar` slot to the left of the content column when registered. `thread` / `composer` are for a screen's own layout.
- `src/shell/state.ts` — `route` (current path signal; `route.set('/app/...')` navigates), `hostOrigin`, `hostName`, `lang`.

## API layer

- `src/core/api.ts` — `createCairnClient({ origin, deviceToken, fetch })`: `bootstrap()`, `streamTicket()`, `openTeamStream(teamId, ticket, signal)`, `getJson(path)`, `sendJson(method, path, body)`; `SseParser`; `BootstrapPayload`. Types come from `@cairn/shared`.
- `src/core/invalidation.ts` — `invalidationFor(streamEvent)` maps stream events to snapshot keys; `reconcile` / `reconnect` mean refetch bootstrap.
- `src/core/snapshot.ts` — `createSnapshotStore<T>()` (hydrate, markStale, clearStale, subscribe).
- `src/core/hosts.ts` + `src/shell/hostStore.ts` — host file (`cairn-host.json`, shared with the Tauri shell); `deviceTokenFor(hosts, origin)` gives the Bearer token.

## Theme

- `src/theme/theme.ts` — `color(name)`, `isDark`, `tint(tone)`, `radii`, `spacing`, `glass` (sidebar/composer glass style). Tokens are generated from `apps/web/DESIGN.md` by `scripts/gen-theme.mjs` into `src/theme/tokens.gen.ts`.
- `src/theme/ui.tsx` — `Button`, `Card`.

## Build and run

`nsh` builds on the Mac mini only; Linux CI does not build `apps/native`. See `scripts/ops/` once the native gate lands.
