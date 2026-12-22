# Web rules

`apps/web` is the shared React SPA for desktop browser/PWA and `apps/tauri` shell (desktop 800px+; phone 640px and below is frozen).

- Before editing `src/`, read `apps/web/DESIGN.md` and run `node scripts/gates/design-rules-for.mjs <paths>`. Copy uses `CONTEXT.md` (`test/design-vocabulary-rules.test.ts`); task state words come from `STATUS_WORDS` (`src/board/status-words.ts`, `test/task-running-word.test.tsx`).
- State ownership: server responses are truth, TanStack Query is cache, local state is interaction in progress, URL identifies shareable navigation. Keep heavy panels lazy-loaded and preserve the shell during transitions.
- Stream selection: `src/kept-range.ts` keeps selections by `data-stream-row` (`VirtuosoStream`); painting lives separately in `src/selection-highlight.ts` (`e2e/selection-survives-scroll.spec.ts`).
- New-build reload: `src/stale-build-reload.ts` drives both the sidebar button and idle auto-reload. In-flight work calls `holdReload()` (`src/api/attachments.ts`, `src/api/provider.tsx`); typed fields hold unless under `[data-reload-safe]` (`test/reload-on-new-deploy.test.ts`).
- Smoothness gate: `pnpm --filter @cairn/web perf` (budgets in `apps/web/perf/BUDGETS.md`); lower ceilings in `apps/web/perf/budgets.json` in the same commit when improving a metric.
