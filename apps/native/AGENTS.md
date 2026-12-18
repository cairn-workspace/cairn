# apps/native

Cairn desktop shell on Native Shell (NSH, pinned v0.10.0). One NSH app owns the window, tray, menus, host file, updater and a web view for every route that has no native screen yet. Native screens plug in through `CONTRACT.md`.

## Build and run

- NSH tooling runs on macOS (the Mac mini); Linux CI does not build this app. `pnpm -r typecheck` and `build` skip it on purpose: it defines neither script.
- Unit tests: `pnpm --filter @cairn/native exec vitest run` (pure logic under `src/core/`).
- Type check: `nsh check` in this directory (reports `@cairn/shared` resolution errors that `nsh build` ignores).
- Gate: `scripts/ops/mini-run.sh -- bash apps/native/gate/run.sh` replays the web perf fixtures through `gate/GateApp.tsx` and reads `nsh::fps`, remount counts and accessibility-tree sampling. `pnpm prepush` runs it for changes under `apps/native/` and `apps/web/perf/`. The two negative controls must stay red.
- Release build and update archive: `scripts/package-release.sh` (see `docs/native/release.md`).

## Rules

- Keep the bundle id `com.xiechimon.cairn` and the host file `cairn-host.json`; the Tauri build reads the same file.
- Mount the web view only while a path without a registered native route is open (`src/screens/Outlet.tsx`); never keep it mounted behind a native screen.
- Read a signal that must not rebuild a component with `untracked(...)`; choose branches with `<If>`, not a ternary, so a streaming row keeps its view.
- State shown to the user comes from the server through `src/core/api.ts`; no second client state model.
- Defects in NSH get a minimal repro in `docs/native/nsh-upstream.md`; do not work around one silently.
- `src/core/bridge.gen.ts` and `src/theme/tokens.gen.ts` are generated (`scripts/gen-bridge.mjs`, `scripts/gen-theme.mjs`); edit the source, regenerate.
