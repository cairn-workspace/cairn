---
name: ui-inventory-cairn
description: Interface inventory of the Cairn web app — capture every Dialog, Sheet, Popover and route at 1440/390 light/dark, DOM-audit and grade each. Use when asked to inventory, screenshot or grade all screens, or when a screen is missing from an inventory.
---

# ui-inventory-cairn

The screen list is derived from code (`scripts/surfaces.mjs`: every Dialog / Sheet / Popover surface and every route under `apps/web/src`), so the inventory is done when **coverage** passes: every derived screen has a capture newer than the source files that draw it. "Not reached" is not an outcome; reach the screen.

1. Build the fixture bundle and serve it:
   `pnpm --filter @cairn/web exec vite build --mode fixture --outDir <scratch>/dist --emptyOutDir`, then `pnpm --filter @cairn/web exec vite preview --outDir <scratch>/dist --host 127.0.0.1 --port <free> --strictPort`.
2. Capture: `node scripts/capture.mjs --out <dir> --base http://127.0.0.1:<port> --dist <scratch>/dist [--only id,id]`. It shoots every recipe in `scripts/recipes.mjs` at the four variants, runs `scripts/dom-audit.js` on the screen's root, merges `results.json`, and ends with the coverage check. Done when it exits 0. An OUTDATED line names a shot older than a source file that draws it (the screens its recipe covers and the page its URL opens): shoot that recipe again on the current build. An UNSHOT line names a variant the recipe did not reach (a phone opens the sidebar from `narrow-menu`, for one): fix the recipe for that size, or give the recipe `variants` when the screen exists at one size only.
3. Each MISSING id gets a recipe, by the shortest real path:
   - fixture `?scenario=` plus clicks, hover or text selection (`dragSelect`);
   - `before` for `page.route` mocks of one endpoint (pattern: `apps/web/e2e/*`);
   - `live:` a profile in `SERVERS` — a real `apps/server` on a scratch `CAIRN_HOME` serving the fixture dist without `?scenario=`. `fresh` / `freshModel` (first run, before and after a provider), `gate` / `gatePassword` (token gate), `owner` (password sign-in, for owner-only screens), `lan` (non-loopback origin, which pairing needs), `installed` (seeded projects, memory, compacted thread, Slack row).
   - desktop-only screens: `init: desktopShell(...)` stands in `window.cairnDesktop`. Only the real Tauri window shows the titlebar and traffic lights; check those there.
   External sign-ins (ChatGPT, GitHub device code, WeChat QR) are captured up to the hand-off.
   A branch that no caller can render (read every caller first) is dead code: delete it, and it leaves the derived list.
4. Look at every capture at all four variants as a user would, against `apps/web/DESIGN.md` and `design/surfaces/*.md`. Grade each recipe `ok` / `minor` / `raw` (`dup` for a repeat) with a note naming the defect.
5. Build the page with `scripts/page.mjs` (`inventoryRows` + `inventoryTable`): it refuses when coverage fails or a capture has no grade.

A new dialog or popover in `apps/web/src` shows up as MISSING on the next run; a component no product code renders is skipped.
