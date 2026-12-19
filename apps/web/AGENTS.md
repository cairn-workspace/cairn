# Web rules

`apps/web` is the shared user interface for browser/PWA and the desktop shell. Scope is the desktop and the browser on a desktop, 800px and up; the phone layout at 640px and below is frozen, neither designed for nor accepted. It is a React SPA backed by the server API and realtime invalidation; it is not a separate product with its own business state.

Before editing `src/`: read `apps/web/DESIGN.md` (tokens, component table, process rows `P2`/`P3`/`P7`) and run `node scripts/gates/design-rules-for.mjs <paths>` for the rows that apply. Copy uses the `CONTEXT.md` words; `test/design-vocabulary-rules.test.ts` fails on its Avoid terms. A task's state word is a `STATUS_WORDS` value (`src/board/status-words.ts`, type `StatusWord`) read from the task's live phase; `test/task-running-word.test.tsx` fails on any other word on a chip, hover card, task head or task row.

## Loading model

The client starts from the bootstrap API where possible, then uses TanStack Query and realtime events to refresh focused data. Heavy panels and visualizations should lazy-load. Do not add full-page spinners for transitions that can preserve the current shell.

State ownership:

- server responses are the source of truth,
- query cache is a client cache,
- local component state is only for interaction in progress,
- URL state identifies the selected surface/resource when navigation should be shareable.

## Text selection in streams

A selection or quote mark in a chat stream is kept as row key plus text offset by `src/kept-range.ts`, through the `data-stream-row` key `VirtuosoStream` puts on each virtualized row, so it survives rows unmounting and remounting while scrolling. How a selection is painted lives apart, in `src/selection-highlight.ts`. `e2e/selection-survives-scroll.spec.ts` guards the keeping.

## New-build reload

`src/stale-build-reload.ts` is the only version checker: one detection drives both the sidebar refresh button and the automatic reload, which waits until nobody is using the page. Work a reload would lose holds it: in-flight work calls `holdReload()` for its duration (uploads in `src/api/attachments.ts`, mutations in `src/api/provider.tsx`); typed text holds by itself unless its field sits under `[data-reload-safe]`, which only a surface whose text survives a reload sets (the saved composer draft, search fields). `test/reload-on-new-deploy.test.ts` covers each hold.

## Desktop relation

`apps/tauri` is a shell/integration layer around the same web product. Desktop-specific behavior belongs there only when it truly requires native integration (window/menu/tray/update behavior). Do not fork product UI logic into the desktop app.

## Performance and accessibility

Performance is part of the surface contract. Keep the initial bundle small, lazy-load heavy viewers, avoid layout shift, and preserve typing responsiveness. Accessibility is not a post-pass: semantic controls, focus visibility, keyboard paths, target size and reduced-motion behavior are required when the component is built.

The UI smoothness gate replays real Coordinator turns and fails on flicker or a budget breach: `pnpm --filter @cairn/web perf`, budgets and flicker definition in `apps/web/perf/BUDGETS.md`. A change that lowers a number lowers its ceiling in `apps/web/perf/budgets.json` in the same commit.
