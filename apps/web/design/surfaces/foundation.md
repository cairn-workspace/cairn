# Foundation: color, type, layout, icons, brand

The shared base every surface sits on. Token values live in `apps/web/src/styles/shadcn.css` (the file `components.json` points the shadcn CLI at): its first `:root` block holds theme-independent tokens (motion, z-index, type, radii, sizes, formulas over color slots) followed by the dark colors; `.light` overrides the colors only. A palette change touches one file. The gallery (`pnpm --filter @cairn/web dev`, `/design.html`) renders these tokens, and its Doc check compares the frontmatter of `apps/web/DESIGN.md` with the rendered values in both themes. Components write token names, never hex values .

## Rules

Scope: `apps/web/`

Shared visual, copy and accessibility rows; they load for every path under `apps/web/` via `node scripts/design-rules-for.mjs`. The detail each row compresses lives in this file and `apps/web/DESIGN.md`.

| Id | Rule | Check |
|---|---|---|
| C1 | One fact, one wording: a status comes from one selector and is not restated differently elsewhere on the page. | H |
| C3 | Secondary controls reveal on hover, focus or proximity and take zero layout space when hidden (reachable via press menu or visible trigger on touch/`<=640px`); hover meta sits outside its bubble without shifting or covering text. | M `e2e/chief-message-toolbar.spec.ts` |
| C4 | Every icon-only control has a visible tooltip and an accessible name. | M `e2e/a11y-axe-sweep.spec.ts`: hover shows a tooltip and icon buttons carry an accessible name |
| C5 | No raw error text reaches the user: map it to a plain sentence saying what to do next; raw text lives in a tooltip or details. | H |
| C7 | A disabled control says why next to it. | H |
| C15 | A task is named by its title wherever a person reads it; no composer trigger, picker or inserted token names a task by its sequence number. | G `e2e/chief-composer-tools.spec.ts`, `test/segments-mention-nav.test.ts` |
| C19 | A user-data picker with more than 10 options filters as you type; build it from `components/filter-picker.tsx`. | G `e2e/picker-filter.spec.ts` |
| C21 | A picker of something invisible (sound, haptics, timing) lets the user experience the real artifact in place, never a description alone. | H |
| C23 | What the user already sees stays put while a live surface updates: no remount and no offset change until it settles. | G `e2e/chief-live-stability.spec.ts` |
| C24 | A change the user makes shows in the same frame; a failure puts the row back and says so. | M `e2e/chief-home-tasks-panel.spec.ts` |
| C25 | No inert UI: a control offering fewer than two real choices, or a label that only says something cannot be done, is not rendered. | M `e2e/settings-routing.spec.ts` (C25 test) |
| C27 | An action on a whole document or dialog (copy, download, view source) is an icon-only ghost button with a tooltip in the dialog head beside close (`DialogShell` `headerAction`), never a text button under the title; it confirms in place. | H |
| C28 | A secret shown once (a webhook token or enrollment code) appears in a modal whose only close is an explicit "I saved it" action, with the full value, a copy button and a line saying it cannot be viewed again; the list row behind it shows only the masked form from the start, never the value inline. | H |
| C29 | A resizable edge stays a 1px hairline at rest and at most 2px on hover or drag, while its invisible hit zone is 24px wide, lying outside the panel except for the panel's own 4px padding, so the pointer grabs it without hunting and no panel control loses its click. | H |
| C34 | Transient status, hints, validation and loading text appear inside an existing element (chip, row, button state), a reserved fixed-height slot, or an overlay (tooltip, popover, toast); they never insert into the flow and move content below (CLS = 0, stricter than Core Web Vitals). | M `e2e/no-layout-shift.spec.ts` (C34) |
| C35 | Core Web Vitals INP: every press, click and keypress paints its visible answer (or pending state under slow network) within 200 ms, with p98 PerformanceObserver event duration at most 200 ms. The 200 ms budget scales with the page's measured script throughput, as C36's does, so a shared, slower runner does not report its own scheduling as an app delay. | M `e2e/web-vitals-perf.spec.ts` (C35) |
| C36 | INP typing diagnostic: typing in the Coordinator composer or the add-task row never blocks the main thread, with PerformanceObserver longtask entries reporting zero tasks over 50 ms at reference CPU speed: the budget scales with the page's measured script throughput so a shared, slower runner does not report its own scheduling as an app long task. | M `e2e/web-vitals-perf.spec.ts` (C36) |
| C37 | Core Web Vitals loading and stability per surface: opening main surfaces and switching threads paints LCP within 2.5 s and keeps load CLS at most 0.1 on the fixture stack, while measuring and reporting FCP and TTFB. | M `e2e/web-vitals-perf.spec.ts` (C37) |
| V1 | Colors, sizes, radii and shadows come from tokens; no hex, no arbitrary pixel values. | H |
| V3 | No gradients, neon glows, heavy shadows, gradient text, frosted blur panels, decorative blobs or emoji as icons or labels. | M `test/anti-slop-foundations.test.ts` |
| V4 | No box-in-box, nested cards or extra dividers: a list is rows in one `ListCard` with no lines between rows (`ListCard` and `SettingsCard` draw no inner dividers); group with space instead of lines; one card corner per page. | H |
| V5 | ~90% neutral surfaces and ink; one interactive accent, blue (`--primary` fill, `--focus-ring`, `--chat-link`, on-switch, count badge, text selection), and ochre (`--card-button`, `--accent-text`) only for waiting-on-you; plus green running dot and red failure (exceptions: task tint, PR state, chart series). | H |
| V6 | One primary action per screen: `variant="primary"` on the action that moves the main task forward; banners and cards beside the conversation, settings rows and dialog Cancel use `secondary`; card actions are text links. | M `e2e/a11y-axe.spec.ts` (P3 V6 step), `e2e/settings-routing.spec.ts` |
| V8 | Spacing stays on the 4px grid (4/8/12/16/24 steps via tokens and the Tailwind scale) plus the 2px and 6px half steps; gaps never use 10px or 14px; the frontmatter padding tokens and pristine vendored shadcn files are the named exceptions; arbitrary pixel spacing only shrinks. | M `test/design-vocabulary-rules.test.ts` (V8); H |
| V11 | A project carries no colour: its chosen icon or a name-derived neutral glyph; only a person's `SeededAvatar` may be a tinted letter. | M `test/anti-slop-foundations.test.ts` |
| V13 | Type budget: sizes come from the seven steps (`text-greeting` 32, `text-title` 18, `text-body` 16, `text-reply` 16 on the prose line, `text-ui` 14, `text-code` 13, `text-caption` 12), at most 6 per screen; at most 3 font weights; at most 9 size and weight pairs. | H |
| V14 | Icon uniformity: lucide stroke 1.75, sizes 16, 20 or 22px by role. | H |
| V16 | No texture or gradient on surfaces; ink grain only on the brand spiral. | M `test/anti-slop-foundations.test.ts` |
| V20 | An object list is rows in one card, not a grid of identical cards; the results panel's preview row is the exception. | H |
| V22 | Sentence case and normal tracking: no uppercase labels; `letter-spacing` normal on every text node. | H |
| V23 | No weight of 800 or more and no italic in chrome; emphasis is weight or ink step; bold (`strong`, `b`) is 600. | M `test/design-vocabulary-rules.test.ts` |
| V27 | Every count, time and figure renders in tabular figures; the body sets `tabular-nums` so text inherits them. | M `test/design-vocabulary-rules.test.ts` |
| V28 | Layers separate by surface lightness, not stroke: window `canvas` < sheet `background` < `popover` in light, and in dark the window chrome is lighter than the sheets with `popover` lightest; a sheet's edge is `--sheet-edge`, a menu's `--popover-edge`, the selection capsule's `--select-edge`; an outlined group fills with `card` in dark. | H |
| V29 | A status glyph sits on the optical centre of its box. | H |
| V30 | A row of controls or fields fills its card: no blank region of 40% of a row's width at one side while a sibling spans full width; one-line sentences exempt. | H |
| T1 | One language per screen: UI strings go through `t()`, no English inside Chinese labels; use the `CONTEXT.md` glossary term for thread, task and agent. | M `test/i18n-coverage.test.ts` |
| T4 | Copy is plain: no exclamation mark, emoji or hype word in UI strings; a one-sentence title ends without a period; visible copy states what is, never why (no `因为`, `所以`, `because`); a reason or background sentence goes behind an `InfoTip` (the `info` prop on `SettingsSection`, `SettingsRow`, `IntegrationRow` or `DialogShell`), shown on hover and focus. | H |
| T5 | One word per state and one name per concept: copy uses the status words and the register of `CONTEXT.md` (`## Status words`, `## Copy register`) — neutral written Chinese, no spoken softeners, no English contractions. | M `test/design-vocabulary-rules.test.ts` reads the Avoid columns of `CONTEXT.md` |
| A2 | Keyboard focus is visible (`--focus-ring`); `prefers-reduced-motion` respected; animate only `opacity` and `transform` except the named Growth utilities. | H |
| A3 | axe reports 0 violations at `wcag2a/aa/21aa/22aa` in light and dark. | M `e2e/a11y-axe.spec.ts` |
| A4 | Loading shows nothing for 150 to 300ms, then a skeleton in the final shape whose rows sit at the loaded tops. | M `e2e/chief-home-tasks-panel.spec.ts`; other panels H |
| A7 | Interactive controls use semantic `<button>`, `<a>` or native controls rather than clickable `<div>`/`<span>` or bare `<select>`. | G biome `lint/a11y` (`noStaticElementInteractions`, `useKeyWithClickEvents`, `useSemanticElements`) |
| C39 | Images provide an explicit `alt` attribute (`alt=""` when decorative) and suppress drag on interactive links (`-webkit-user-drag: none`). | G biome `lint/a11y/useAltText`; drag suppression H |
| C40 | Non-input controls set `user-select: none`; headings set `text-wrap: balance` and scroll margin; text selection and a quoted span's mark (`::highlight(cairn-quote)`) are the accent `--focus-ring` at 32%, never a neutral fill, which vanishes on the bubble fills. | M `e2e/chief-selection-quote.spec.ts` (C40) measures the painted mark on a reply bubble |
| C44 | Global `keydown` listeners guard against editable targets or Escape-only dismissal. | H |
| A8 | WCAG 2.2 target size (SC 2.5.8): interactive controls outside inline prose links measure at least 24 by 24 CSS pixels on desktop and 44 by 44 on touch (`pointer: coarse`), a small control widening its hit area with an `after:` inset; the usage heatmap day cells are exempt. | H |
| A9 | WCAG 2.2 focus not obscured (SC 2.4.11): tabbed controls are not covered by sticky headers, docked composers or overlays. | H |
| A10 | Drag-reorderable lists keep pointer drag and keyboard reordering (Space + arrow keys on the row or drag handle) without extra hover up/down move buttons (owner decision 2026-11-27). | M `e2e/providers-order.spec.ts` |
| V32 | Titles are `text-title` 18px at 600, body `text-body` 16px, UI text `text-ui` 14px at 400 or 500. Reading text has two inks, `ink` and `ink-2` (light `#1f2328`/`#5f6165`, dark `#e6edf3`/`#b7bbc0`), 4.5:1 on every surface, hover fill and the selection capsule; `ink-3` (`text-content-faint`) marks disabled controls and decoration only; ochre text is `accent-text`. | H |
| V38 | Buttons have three tiers: `primary` (opt-in accent fill, `--primary` with `--primary-foreground`), `secondary` (default: `--tonal` capsule, no hairline) and `ghost` (text only); `destructive` and `link` are roles. Labelled buttons are capsules, icon buttons `--radius-plate` squares; one shared block in `styles/app.css` paints hover and press. Retired names (`outline`, `default`, `DIALOG_TEXT_BUTTON`, `content-tertiary`, `content-dim`, `text-meta`, `text-heading`, `border-input` and their kin) never return. | M `test/design-tokens.test.ts` (V38) |
| V33 | Radii scale with component size from tokens (6px compact rows, tiles and inline code; 8px controls, items and plates; 10px sheets; 12px cards and dialogs; 14px menus and composer; 18px bubbles; `--radius-button` full for labelled buttons and the selection capsule; concentric outer = inner + padding; zero arbitrary pixel radii). | H |
| V34 | A count badge is caption size at 600 in tabular figures and caps at `99+` (`BadgeCount`). | M `test/design-vocabulary-rules.test.ts` (V34) |
| V37 | A media frame holds its aspect ratio before it loads (`aspect-square` thumbnails and avatars, `aspect-[16/10]` screens, `aspect-[1/1.414]` pages), so loading never resizes it. | H |
| T9 | Inline code is one skin, `CODE_PILL_CLS`: JetBrains Mono at `text-code` 13px on `--prose-code-fill` with the 6px compact radius; no `<code>` builds its own pill. | M `test/design-vocabulary-rules.test.ts` (T9) |
| T10 | A one-line label truncates with an end ellipsis (`truncate`); a multi-line preview clamps at two or three lines and never above five; the full text is one click away. | M `test/design-vocabulary-rules.test.ts` (T10) |
| T11 | A file name, branch or path cuts in the middle (`truncateMiddle`), keeping its start and extension, with the full value as its `title`. | M `test/design-vocabulary-rules.test.ts` (T11) |
| C49 | A horizontal strip of cards or attachments snaps each item's start (`snap-x snap-mandatory`, `snap-start`); a vertical list never snaps. | M `test/design-vocabulary-rules.test.ts` (C49) |
| C50 | A scroll area whose content continues past an edge fades that edge (`scroll-fade` utilities, `useScrollFade`) only while more content lies that way. | M `e2e/chat-composer-inset.spec.ts` |
| C53 | Renaming edits in place: the row becomes the field with the name selected; Enter or blur saves, Escape or an unchanged name cancels; no rename dialog. | M `e2e/sidebar-projects.spec.ts` |

## Direction

Keyboard-first self-hosted engineering workbench in the manner of a native Mac app: a neutral grey window holds sheets of near-white (light) or deep blue-black (dark) paper; one blue accent marks what is interactive (primary action, focus, links, selection, on-switch), ochre is reserved for what waits on you, and calm green (running) strictly for live execution.

## Colors

- Layers (light / dark): window and sidebar `--canvas` (#f4f4f4 / #292c2f), sheets `--background` (#fbfbfb / #12161c), menus, ⌘K and dialogs `--popover` = `--dialog-surface` (#ffffff / #373c41), `--card` (#ffffff / #1e2023), the selection capsule `--select-fill` (#f5f6f7 / #45494d), dark text fields `--field-fill` (= `--card`, #1e2023, Rex's field tone; `--field-hover` #25282b), so a placeholder keeps 4.5:1 on every layer. A sheet sits `--sheet-inset` from the window and `--sheet-gap` from its neighbour with `--radius-sheet` 10px; its edge is `--sheet-edge` (light: 5% black hairline, 0 4 12 shadow, white rim top and bottom; dark: a darker outline, short shadow and a lighter inner rim). Menus use `--popover-edge` (0.5px outline, inner rim, soft drop); the capsule uses `--select-edge`.
- States (D7, black ink in light, white in dark): row hover `--sidebar-hover` (light `rgb(105 109 113 / 0.08)`, dark 5% white), row selected `--sidebar-active` 8%, row press `--sidebar-press` 13%; ghost and menu hover `--menu-hover` 8%, press `--menu-press` 15%; raised controls `--raised-hover` 4%, `--raised-press` 8%. A press is one instant ink-alpha step: no transform and no colour transition.
- Shadows: --e1 = 1px line ring (no drop shadow); --e2 = popover/pill pool + --elevated-ring; --e3 = dialog/drawer shadow + --dialog-ring; dedicated composer/panel tokens (--shadow-composer, --shadow-jump, --panel-shadow). Every menu, popover, Select, toast and dialog draws Rex's `--popover-edge` through `--shadow-popover` and `--dialog-shadow`; a content sheet (`SHEET_PANEL`) draws `--sheet-edge` from 640px up.
- Text inks: `ink` (`--foreground`, #1f2328 / #e6edf3) for titles, body and labels; `ink-2` (`--text-secondary` / `text-content-secondary`, #5f6165 / #b7bbc0) for meta, status, timestamps and icons (`--icon` = ink-2); `ink-3` (`--text-faint` / `text-content-faint`, #848589 / #84888d, at least 3:1 on canvas, sheet, card, popover, secondary and row hover) only for disabled controls and decoration (aria-hidden separators, inactive glyphs, chart gridlines), never for text the user must read. Ochre text uses `--accent-text` (#855700 / #ebb550); `--card-button` stays the ochre fill.
- Borders: `--border-subtle` (`border-border-subtle`, `divide-border-subtle`; 7% black / 6% white) for menu separators and the few row dividers a table still needs (never between `ListCard` or `SettingsCard` rows, V4); `--border` for container edges (cards, panels, popovers, pane splits); `--border-strong` (`border-border-strong`, #8a8b8f / #84888d, 3:1 on every rest layer) for form fields (input, textarea, select trigger) and the off switch.
- Accent and semantic roles: `--primary` is the blue accent fill (#0062f6 / #1c63c7) with white `--primary-foreground`; `--focus-ring` (#0062f6 / #4cabff, `--focus-width`) on focusable controls and inputs (aria-invalid switches to destructive); links `--chat-link` (#0667d8 / #4cabff); on-switch `--switch-on`; count badge `--count-badge` = primary. Ochre = waiting/attention only (`--card-button`, `--accent-text`, `--waiting-ink`, `--badge-attention`, `--pebble-waiting`). Failure is `--destructive` (#c41e2a / #ffa39c). Every status pairs glyph + semantic tint (tint-working, tint-wait, tint-quiet, tint-fail, --pr-open, --pr-pending, --pr-failed, --pr-merged) + label.
- Contrast: every ink × layer pair above, including hover fills and the capsule, meets V32 and the border and ring floors (4.5:1 text, 3:1 glyphs, field edges and ring); `e2e/a11y-axe.spec.ts` checks the rendered pages in both themes.

## Typography

- Serif voice (shadcn.css): Source Serif 4 (--font-serif) reserved for voice-title, voice-greeting, and voice-response.
- UI Sans & Mono: the system UI font (`--font-sans`: `-apple-system`, `BlinkMacSystemFont`, `system-ui`, then Segoe UI and the platform CJK faces; SF Pro on macOS) everywhere else, with OS default font smoothing (no -webkit-font-smoothing override); nothing to download or preload. Mono code uses --font-mono.
- Type scale & weights: Tailwind steps `text-greeting` (display 32), `text-title` (18, weight from `font-title`; the wordmark adds `leading-none`), `text-body` (16), `text-reply` (16 on the 28/15 prose line), `text-ui` (14), `text-code` (13), `text-caption` (12), plus `code-block`, `code-lang` and `md-h1` (= `--type-title`). Weights: 400 body (font-normal), 500 emphasis, 600 titles (font-title, --title-weight, never >= 800). Completed task titles step down to 400 + ink-2.

## Layout, Spacing, A11y & Copy

- 4px grid (V8): spacing/padding tokens live in apps/web/DESIGN.md frontmatter (card-padding, column-gap, board-padding, header-height 56px, sidebar-width 240px, sheet-inset 8px, sheet-gap 8px, corner-line 25px for the mac-desktop traffic-light row, row-height 32px at a 34px pitch). Full viewport heights use dvh; gate hover styles with @media (hover: hover).
- Motion tokens: `--dur-sidebar` 250ms for the sidebar slide, `--dur-panel` 333ms for a pane opening or closing, both on `--ease-panel` (a critically damped spring sampled with `linear()`, no overshoot).
- Accessibility: route changes move focus to heading, set document.title, keep aria-current; settled replies announce via role="status" (errors via role="alert"); dialogs share dialog-shell.tsx / alert-dialog-shell.tsx trap + restore; form errors bind aria-invalid + aria-describedby.
- Copy: zh source is authoritative (src/i18n/en.ts + CONTEXT.md); verb-first buttons (保存, 删除任务, never 确定); destructive confirmations state action and irreversibility (确定删除该任务？此操作不可撤销。); format English plurals/dates with Intl.

## Icons & Brand mark

- Lucide: stroke 1.75 pinned on svg.lucide in app.css; three steps — 16px inline (size-4), 20px standard/nav (size-5, MENU_ITEM_CLS), 22px coarse (size-5.5). Status glyphs share one StatusGlyph circular family; board columns use dashed circle (待开始), pulse (执行中), exclamation (待处理), check (已完成).
- Spiral mark: 30-unit semicircle spiral generated by node scripts/brand/generate-logo.mjs and export-app-icon.mjs (public/logo.svg, logo-mark.svg, apps/desktop/assets/AppIcon.*, test/brand-assets.test.ts). Rendered via BrandGlyph (components/brand-glyph.tsx, stone green #2f5a2a + #f4f6f1 or neutral dark #151615/#cfd0cb, light #ecebe6/#202220). User/project tiles use SeededAvatar (lib/avatar-tint.ts).

## Dark

- Dark (:root) is default; light uses .light (src/styles/shadcn.css). The window chrome (`--canvas` #292c2f) is lighter than the sheets (`--background` #12161c), and menus, ⌘K and dialogs (`--popover` #373c41) are lighter still; line alpha stays visible; dialog backdrop = 50% black, no blur; --e2/--e3 splice a 5% white top --top highlight (inset 0 1px 0).
- Every new semantic color/surface token must be defined in both .light and :root (shadcn.css).
