# Web rules

`apps/web` is the shared user interface for browser/PWA and the desktop shell. It is a React SPA backed by the server API and realtime invalidation; it is not a separate product with its own business state.

Before editing `src/`: read `apps/web/DESIGN.md` (tokens, component table, process rows `P2`/`P3`/`P7`) and run `node scripts/design-rules-for.mjs <paths>` for the rows that apply. Copy uses the `CONTEXT.md` words; `test/design-vocabulary-rules.test.ts` fails on its Avoid terms.

## Loading model

The client starts from the bootstrap API where possible, then uses TanStack Query and realtime events to refresh focused data. Heavy panels and visualizations should lazy-load. Do not add full-page spinners for transitions that can preserve the current shell.

State ownership:

- server responses are the source of truth,
- query cache is a client cache,
- local component state is only for interaction in progress,
- URL state identifies the selected surface/resource when navigation should be shareable.

## Desktop relation

`apps/tauri` is a shell/integration layer around the same web product. Desktop-specific behavior belongs there only when it truly requires native integration (window/menu/tray/update behavior). Do not fork product UI logic into the desktop app.

## Performance and accessibility

Performance is part of the surface contract. Keep the initial bundle small, lazy-load heavy viewers, avoid layout shift, and preserve typing responsiveness. Accessibility is not a post-pass: semantic controls, focus visibility, keyboard paths, target size and reduced-motion behavior are required when the component is built.

## Navigation and focus

- Every navigation target comes from `src/nav/app-nav.ts` (`inAppTo` leaving a surface, `sameSurfaceTo` staying on it); `test/in-app-navigation-guard.test.ts` fails on a hand-built target.
- A surface that unmounts its focused element on Escape or commit returns focus through `src/hooks/focus-return.ts`; `test/escape-focus-guard.test.ts` fails on an Escape handler that neither uses it nor is listed with a reason.
