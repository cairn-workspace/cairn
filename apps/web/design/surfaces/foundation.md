# Foundation: color, type, layout, icons, brand

The shared base every surface sits on. Token values live in `apps/web/src/styles/shadcn.css` (the file `components.json` points the shadcn CLI at): its first `:root` block holds theme-independent tokens (motion, z-index, type, radii, sizes, formulas over color slots) followed by the dark colors; `.light` overrides the colors only. A palette change touches one file. The gallery (`pnpm --filter @cairn/web dev`, `/design.html`) renders these tokens, and its Doc check compares the frontmatter of `apps/web/DESIGN.md` with the rendered values in both themes. Components write token names, never hex values .

## Rules

Scope: `apps/web/`

Shared visual, copy and accessibility rows; they load for every path under `apps/web/` via `node scripts/design-rules-for.mjs`. The detail each row compresses lives in this file and `apps/web/DESIGN.md`.

| Id | Rule | Check |
|---|---|---|
| C1 | One fact, one wording: a status comes from one selector and is not restated differently elsewhere on the page. | M text of one entity is identical across header, list and footer |
| C2 | No capability, no placeholder: never render a block for a feature that is not available; one line says what is off and the action to enable it. | M `test/anti-slop-foundations.test.ts`: no element text matching `^[\s—·-]+$`; no empty fixed-ratio block |
| C3 | Secondary controls reveal on hover, focus or proximity and take zero layout space when hidden (reachable via press menu or visible trigger on touch/`<=640px`); hover meta sits outside its bubble without shifting or covering text. | M `e2e/chief-message-toolbar.spec.ts` (C3), `e2e/chief-reply-actions-overlap.spec.ts` |
| C4 | Every icon-only control has a visible tooltip and an accessible name. | M `e2e/a11y-axe-sweep.spec.ts`: hover shows a tooltip and icon buttons carry an accessible name |
| C5 | No raw error text reaches the user: map it to a plain sentence saying what to do next; raw text lives in a tooltip or details. | M `test/design-vocabulary-rules.test.ts`: toast literals never match `\(.*\)$`, `Error:`, `\b[45]\d\d\b` |
| C6 | Developer switches (feature flags, release buttons) never sit on a user page; they live behind the dev route or dev mode. | H |
| C7 | A disabled control says why next to it. | M `test/anti-slop-foundations.test.ts`: disabled composer send control sits beside explanatory prompt context |
| C12 | An empty state is one sentence and at most one primary action. | H manual visual review |
| C15 | A task is named by its title wherever a person reads it; no composer trigger, picker or inserted token names a task by its sequence number. | G `test/anti-slop-foundations.test.ts`, `e2e/chief-stream-markdown.spec.ts`, `test/anti-slop-foundations.test.ts`, `e2e/chief-composer-tools.spec.ts`, `test/segments-mention-nav.test.ts` |
| C19 | A user-data picker with more than 10 options filters as you type; build it from `components/filter-picker.tsx`. | G `e2e/picker-filter.spec.ts` |
| C21 | A picker of something invisible (sound, haptics, timing) lets the user experience the real artifact in place, never a description alone. | H |
| C23 | What the user already sees stays put while a live surface updates: no remount and no offset change until it settles. | G `e2e/chief-live-stability.spec.ts` |
| C24 | A change the user makes shows in the same frame; a failure puts the row back and says so. | M `e2e/chief-home-tasks-panel.spec.ts` (Mark done lands / fails) |
| C25 | No inert UI: a control offering fewer than two real choices, or a label that only says something cannot be done, is not rendered. | M `e2e/settings-routing.spec.ts` (C25 test) |
| C27 | An action on a whole document or dialog (copy, download, view source) is an icon-only ghost button with a tooltip in the dialog head beside close (`DialogShell` `headerAction`), never a text button under the title; it confirms in place. | M `test/anti-slop-foundations.test.ts` |
| C28 | A secret shown once (a webhook token or enrollment code) appears in a modal whose only close is an explicit "I saved it" action, with the full value, a copy button and a line saying it cannot be viewed again; the list row behind it shows only the masked form from the start, never the value inline. | M `src/schedules/schedule-popover.tsx`, `test/schedule-editor.test.ts` |
| C29 | A resizable edge stays a 1px hairline at rest and at most 2px on hover or drag, while its invisible hit zone is 24px wide, lying outside the panel except for the panel's own 4px padding, so the pointer grabs it without hunting and no panel control loses its click. | M `test/anti-slop-foundations.test.ts` |
| C34 | Transient status, hints, validation and loading text appear inside an existing element (chip, row, button state), a reserved fixed-height slot, or an overlay (tooltip, popover, toast); they never insert into the flow and move content below (CLS = 0, stricter than Core Web Vitals). | M `e2e/no-layout-shift.spec.ts` (C34) |
| C35 | Core Web Vitals INP: every press, click and keypress paints its visible answer (or pending state under slow network) within 200 ms, with p98 PerformanceObserver event duration at most 200 ms. The 200 ms budget scales with the page's measured script throughput, as C36's does, so a shared, slower runner does not report its own scheduling as an app delay. | M `e2e/web-vitals-perf.spec.ts` (C35) |
| C36 | INP typing diagnostic: typing in the Coordinator composer or the add-task row never blocks the main thread, with PerformanceObserver longtask entries reporting zero tasks over 50 ms at reference CPU speed: the budget scales with the page's measured script throughput so a shared, slower runner does not report its own scheduling as an app long task. | M `e2e/web-vitals-perf.spec.ts` (C36) |
| C37 | Core Web Vitals loading and stability per surface: opening main surfaces and switching threads paints LCP within 2.5 s and keeps load CLS at most 0.1 on the fixture stack, while measuring and reporting FCP and TTFB. | M `e2e/web-vitals-perf.spec.ts` (C37) |
| V1 | Colors, sizes, radii and shadows come from tokens; no hex, no arbitrary pixel values. | the design vocabulary checks |
| V2 | Fonts are Source Serif 4, Instrument Sans and JetBrains Mono only. | M `test/anti-slop-foundations.test.ts`: computed `font-family` of every text node is in the set (CJK fallbacks allowed) |
| V3 | No gradients, neon glows, heavy shadows, gradient text, frosted blur panels, decorative blobs or emoji as icons or labels. | M `test/anti-slop-foundations.test.ts`, `test/anti-slop-foundations.test.ts` |
| V4 | No box-in-box, nested cards or extra dividers: a list is rows in one divided `ListCard`, group with space instead of lines; one card corner per page. | M `test/anti-slop-foundations.test.ts`: nested `[data-slot=card]` count is 0; H manual token review |
| V5 | ~90% neutral surfaces and ink; one accent (ochre) for waiting-on-you, focus ring, enabled send and on-switch, plus green running dot and rust failure (exceptions: task tint, count badge, PR state, chart series). | M `test/anti-slop-foundations.test.ts`; H |
| V6 | One primary action per screen, the `primary` Button; card actions are text links; sibling settings actions share `outline`. | M `test/anti-slop-foundations.test.ts`: at most one filled `primary` outside dialog footers on each main surface; `e2e/settings-routing.spec.ts` |
| V7 | Elevation is `--e1`, `--e1-lift`, `--e2` or `--e3` only; no second ring, no raw `box-shadow`. | H manual token review |
| V8 | Spacing stays on the 4px grid (4/8/12/16/24 steps via tokens and the Tailwind scale) plus the 2px and 6px half steps; gaps never use 10px or 14px; the frontmatter padding tokens and pristine vendored shadcn files are the named exceptions; arbitrary pixel spacing only shrinks. | M `test/design-vocabulary-rules.test.ts` (V8); H |
| V9 | Icons are lucide from the project icon set; never invent an icon name. | G `pnpm typecheck` |
| V10 | Pages compose existing pieces before building their own. | H manual visual review |
| V11 | A project carries no colour: its chosen icon or a name-derived neutral glyph; only a person's `SeededAvatar` may be a tinted letter. | M; G `test/anti-slop-foundations.test.ts`, `test/anti-slop-foundations.test.ts`, `e2e/avatar-initial.spec.ts` |
| V12 | At most 2 non-neutral hue families per screen beyond the V5 roles (decoded avatars, provider marks, user content and the V11 tint excluded). Syntax highlighting in code views is exempt: its muted `--code-token-*` palette is mixed from Cairn tokens toward the foreground. | M; `test/anti-slop-foundations.test.ts` |
| V13 | Type budget: sizes from the token steps, at most 6 per screen; at most 3 font weights; at most 9 size and weight pairs. | M; `test/anti-slop-foundations.test.ts` |
| V14 | Icon uniformity: lucide stroke 1.75, sizes 16, 20 or 22px by role. | M; G `test/anti-slop-foundations.test.ts` |
| V15 | Badge budget: at most 3 tinted short-text elements per screen (keycaps excluded); the task glyph tile and chip are not counted. | M; `test/anti-slop-foundations.test.ts` |
| V16 | No texture or gradient on surfaces; ink grain only on the brand spiral. | M; G `test/anti-slop-foundations.test.ts` |
| V17 | A speaker is not repeated: consecutive messages from one speaker show at most one avatar per speaker change. | M; `test/anti-slop-foundations.test.ts` |
| V18 | Like rows fold: three or more sibling rows with the same status sit under one section heading. | M; `test/anti-slop-foundations.test.ts` |
| V19 | A placeholder is not content: no text node consists only of `—`, `·` or `-`. | M; G `test/anti-slop-foundations.test.ts` |
| V20 | An object list is rows in one card, not a grid of identical cards; the results panel's preview row is the exception. | M; G `test/anti-slop-foundations.test.ts`: no grid or stack of three or more outlined 12px-corner cards outside the results panel |
| V21 | No hover shadows or elevation; a hover background covers the whole row or control. | H manual visual review |
| V22 | Sentence case and normal tracking: no uppercase labels; `letter-spacing` normal on every text node. | M; G `test/anti-slop-foundations.test.ts` |
| V23 | No weight of 800 or more and no italic in chrome; emphasis is weight or ink step; bold (`strong`, `b`) is 600. | M; `test/design-vocabulary-rules.test.ts` (V23); G `test/anti-slop-foundations.test.ts` |
| V25 | Text keeps the platform's default font smoothing: no `-webkit-font-smoothing` or `antialiased` utilities. | G `test/anti-slop-foundations.test.ts` |
| V27 | Every count, time and figure renders in tabular figures; the body sets `tabular-nums` so text inherits them. | M `test/design-vocabulary-rules.test.ts` (V27), `test/anti-slop-foundations.test.ts` |
| V28 | Dark layers separate by surface lightness, not stroke; an outlined group fills with `card` in dark. | M `test/anti-slop-foundations.test.ts` |
| V29 | A status glyph sits on the optical centre of its box. | M `test/anti-slop-foundations.test.ts` |
| V30 | A row of controls or fields fills its card: no blank region of 40% of a row's width at one side while a sibling spans full width; one-line sentences exempt. | M `test/anti-slop-foundations.test.ts`: blank region beside content |
| T1 | One language per screen: UI strings go through `t()`, no English inside Chinese labels; use the `CONTEXT.md` glossary term for thread, task and agent. | M `test/design-vocabulary-rules.test.ts`; G `test/anti-slop-foundations.test.ts`: no unapproved Latin word inside CJK strings |
| T2 | Copy says what happened and what to do, in the user's words; errors say how to fix, empty states what is missing. | H |
| T3 | No text node contains a backtick; code renders as `<code>`. | M; G `test/anti-slop-foundations.test.ts` |
| T4 | Copy is plain: no exclamation mark, emoji or hype word in UI strings; a one-sentence title ends without a period; visible copy states what is, never why (no `因为`, `所以`, `because`); a reason or background sentence goes behind an `InfoTip` (the `info` prop on `SettingsSection`, `SettingsRow`, `IntegrationRow` or `DialogShell`), shown on hover and focus. | M; G `test/anti-slop-foundations.test.ts` |
| T5 | One word per state and one name per concept: copy uses the status words and the register of `CONTEXT.md` (`## Status words`, `## Copy register`) — neutral written Chinese, no spoken softeners, no English contractions. | M; G `test/anti-slop-foundations.test.ts` reads the Avoid columns |
| A1 | Click targets are at least 24px on desktop and 44px on touch. | M hit area, also under `pointer: coarse`; `test/anti-slop-foundations.test.ts` measures the Tasks panel checkbox |
| A2 | Keyboard focus is visible (`--focus-ring`); `prefers-reduced-motion` respected; animate only `opacity` and `transform` except the named Growth utilities. | M `test/design-vocabulary-rules.test.ts`: no unguarded `outline-none` and `prefers-reduced-motion` present |
| A3 | axe reports 0 violations at `wcag2a/aa/21aa/22aa` in light and dark. | M `e2e/a11y-axe.spec.ts` |
| A4 | Loading shows nothing for 150 to 300ms, then a skeleton in the final shape whose rows sit at the loaded tops. | M Tasks and Made: `tops()` of the skeleton rows equal the loaded rows' in `e2e/chief-home-tasks-panel.spec.ts`; other panels H |
| R1 | Every state in P3 is checked at 1440px and 390px, light and dark; no horizontal scroll at 390. | M `test/anti-slop-foundations.test.ts`: `scrollWidth <= innerWidth` at 390px |
| A7 | Interactive controls use semantic `<button>`, `<a>` or native controls rather than clickable `<div>`/`<span>` or bare `<select>`. | M `test/design-vocabulary-rules.test.ts`: zero clickable `div`/`span` and bare `<select>` |
| C38 | Controls use `touch-action: manipulation`; overlays set `overscroll-behavior: contain`; edge `overscroll-behavior: none` stays in `@media (pointer: fine)`. | M `test/design-vocabulary-rules.test.ts` checks `src/styles/app.css` |
| C39 | Images provide an explicit `alt` attribute (`alt=""` when decorative) and suppress drag on interactive links (`-webkit-user-drag: none`). | M `test/design-vocabulary-rules.test.ts` checks `<img>` props and `src/styles/app.css` |
| C40 | Non-input controls set `user-select: none`; headings set `text-wrap: balance` and scroll margin; text selection and a quoted span's mark (`::highlight(cairn-quote)`) are the ochre `--card-button` at 32%, never the neutral `--accent`, which equals the reply bubble fill. | M `test/design-vocabulary-rules.test.ts` checks `src/styles/app.css`; `e2e/chief-selection-quote.spec.ts` (C40) measures the painted mark on a reply bubble |
| C41 | Email, URL and password inputs set `spellCheck={false}` to suppress browser red underlines on addresses and secrets. | M `test/design-vocabulary-rules.test.ts` checks input sites |
| C42 | HTML entries declare `viewport-fit=cover`; CSS sets explicit per-theme `color-scheme` and `paintTheme` syncs `documentElement.style.colorScheme`. | M `test/design-vocabulary-rules.test.ts` checks HTML, `src/styles/shadcn.css`, `src/theme.ts` |
| C44 | Global `keydown` listeners guard against editable targets or Escape-only dismissal. | M `test/design-vocabulary-rules.test.ts` inspects global `keydown` handlers |
| T6 | Rendered transcript `<pre>` and `<code>` elements set `translate="no"`; `transition-all` and `hover:font-*` weight shifts are banned. | M `test/design-vocabulary-rules.test.ts` checks `src/detail/` and utility classes |
| T7 | Chinese UI copy uses typographic `…`, single spaces around standalone numeric units like `10 MB`, and `text-autospace: normal`. | M `test/design-vocabulary-rules.test.ts` scans CJK strings and `src/styles/app.css` |
| V31 | UI chrome forbids light font weights below 400 (`font-thin`, `font-extralight`, `font-light`) and sets `-webkit-text-size-adjust: 100%`. | M `test/design-vocabulary-rules.test.ts` scans weights and `src/styles/app.css` |
| A8 | WCAG 2.2 target size minimum (SC 2.5.8): interactive controls outside inline prose links measure at least 24 by 24 CSS pixels on desktop and 44 by 44 on touch, a small control widening its hit area with an `after:` inset; the usage heatmap's day cells are exempt as essential presentation. | M `test/anti-slop-foundations.test.ts` |
| A9 | WCAG 2.2 focus not obscured (SC 2.4.11): tabbed controls are not covered by sticky headers, docked composers or overlays. | M `test/anti-slop-foundations.test.ts` |
| A10 | Drag-reorderable lists keep pointer drag and keyboard reordering (Space + arrow keys on the row or drag handle) without extra hover up/down move buttons (owner decision 2026-11-27). | M `e2e/providers-order.spec.ts`, `e2e/settings-routing.spec.ts` |
| V32 | Titles are 18px at 600, body 16px and UI text 14px at 400 or 500; text has two inks, primary `ink` and secondary `ink-2` (light `#181818`/`#545454`, dark `#ededed`/`#b0b0b0`), besides the V5 role colours. | M `test/anti-slop-foundations.test.ts`: computed title, section, label and secondary text in light and dark, 1440px and 390px |
| V33 | Radii scale with component size from tokens (6px compact rows and inline code, 8px controls/items, 12px cards/sheets, 14px menus/composer, 18px bubbles; concentric outer = inner + padding; zero arbitrary pixel radii). | M `test/anti-slop-foundations.test.ts` |
| T8 | No taglines, subtitles or explanatory text — convey hierarchy by type, alignment and spacing; helper text only ratchets down. | M `test/settings-row-status.test.ts` (helperText); H |
| V34 | A count badge is caption size at 600 in tabular figures and caps at `99+` (`BadgeCount`). | M `test/design-vocabulary-rules.test.ts` (V34) |
| V35 | A label and its value share one row: the label at the start, the value or control end-aligned in the shared value column (`SettingsRow`, `SETTINGS_VALUE_COL_CLS`), never stacked label over value in a settings card. | H |
| V36 | Text of different sizes on one line aligns on the baseline (`items-baseline`); an icon or control beside text aligns on the centre (`items-center`). | H |
| V37 | A media frame holds its aspect ratio before it loads (`aspect-square` thumbnails and avatars, `aspect-[16/10]` screens, `aspect-[1/1.414]` pages), so loading never resizes it. | H |
| T9 | Inline code is one skin, `CODE_PILL_CLS`: JetBrains Mono at `text-code` 13px on `--prose-code-fill` with the 6px compact radius; no `<code>` builds its own pill. | M `test/design-vocabulary-rules.test.ts` (T9) |
| T10 | A one-line label truncates with an end ellipsis (`truncate`); a multi-line preview clamps at two or three lines and never above five; the full text is one click away. | M `test/design-vocabulary-rules.test.ts` (T10) |
| T11 | A file name, branch or path cuts in the middle (`truncateMiddle`), keeping its start and extension, with the full value as its `title`. | M `test/design-vocabulary-rules.test.ts` (T11) |
| C49 | A horizontal strip of cards or attachments snaps each item's start (`snap-x snap-mandatory`, `snap-start`); a vertical list never snaps. | M `test/design-vocabulary-rules.test.ts` (C49) |
| C50 | A scroll area whose content continues past an edge fades that edge (`scroll-fade` utilities, `useScrollFade`) only while more content lies that way. | M `e2e/chat-composer-inset.spec.ts` |
| C51 | A dragged row lifts above its siblings (`bg-popover`, `--e2`, `cursor-grabbing`) and settles back with no shadow at rest (V21). | H |
| C52 | A switch applies its setting the moment it flips; a checkbox marks a choice that a later Save, Add or Import button commits, or a list item done. | H |
| C53 | Renaming edits in place: the row becomes the field with the name selected; Enter or blur saves, Escape or an unchanged name cancels; no rename dialog. | M `e2e/sidebar-projects.spec.ts` |

## Direction

Keyboard-first self-hosted engineering workbench styled after Paper/stone calm: pale warm surfaces, single ochre accent (accent) reserved for needs-you attention, and calm green (running) reserved strictly for live execution.

## Colors

- Layers: sheet = canvas = page & --sidebar-surface (#f5f4f0 light / #1f201f dark), card & popover elevated cleanly with 1px CSS --hairline line border rings.
- Shadows: --e1 = 1px line ring (no drop shadow); --e2 = popover/pill pool + --elevated-ring; --e3 = dialog/drawer shadow + --dialog-ring; dedicated composer/panel tokens (--shadow-composer, --shadow-jump, --panel-shadow, --shadow-popover, --dialog-shadow).
- Text inks: ink (#181818 / #ededed) for primary reading, ink-2 (#545454 / #b0b0b0) for secondary prose, ink-3 & ink-4 for muted metadata and decorative/dim icons (test/dark-text-tertiary-contrast.test.ts).
- Focus & Semantic Roles: --focus-ring (ochre, --focus-width) on focusable controls and inputs (aria-invalid switches to destructive). Accent = waiting/attention only (--waiting-ink, --badge-attention, --count-badge). Primary actions use primary (ink), never ochre. Every status pairs glyph + semantic tint (tint-working, tint-wait, tint-quiet, tint-fail, --pr-open, --pr-pending, --pr-failed, --pr-merged) + label.

## Typography

- Serif voice (docs/research/serif-typography-2026-11-08.md, shadcn.css): Source Serif 4 (--font-serif) reserved for voice-title, voice-greeting, and voice-response.
- UI Sans & Mono: Instrument Sans (--font-sans) everywhere else with OS default font smoothing (no -webkit-font-smoothing override); mono code uses --font-mono. Self-hosted in public/fonts (font-display: swap, preloaded in index.html and design.html).
- Type scale & weights: Tailwind steps text-greeting, text-page, text-brand, text-heading, text-card-title, text-ui, text-meta, text-code, text-caption. Weights: 400 body (font-normal), 500 emphasis, 600 titles (font-title, --title-weight, never >= 800). Completed task titles step down to 400 + ink-2.

## Layout, Spacing, A11y & Copy

- 4px grid (V8): spacing/padding tokens live in apps/web/DESIGN.md frontmatter (card-padding, column-gap, board-padding, header-height 56px, sidebar-width 220px). Full viewport heights use dvh; gate hover styles with @media (hover: hover).
- Accessibility: route changes move focus to heading, set document.title, keep aria-current; settled replies announce via role="status" (errors via role="alert"); dialogs share dialog-shell.tsx / alert-dialog-shell.tsx trap + restore; form errors bind aria-invalid + aria-describedby.
- Copy: zh source is authoritative (src/i18n/en.ts + CONTEXT.md); verb-first buttons (保存, 删除任务, never 确定); destructive confirmations state action and irreversibility (确定删除该任务？此操作不可撤销。); format English plurals/dates with Intl.

## Icons & Brand mark

- Lucide: stroke 1.75 pinned on svg.lucide in app.css (test/icon-stroke.test.ts); three steps — 16px inline (size-4), 20px standard/nav (size-5, MENU_ITEM_CLS), 22px coarse (size-5.5). Status glyphs share one StatusGlyph circular family; board columns use dashed circle (待开始), pulse (执行中), exclamation (待处理), check (已完成).
- Spiral mark: 30-unit semicircle spiral generated by node scripts/brand/generate-logo.mjs and export-app-icon.mjs (public/logo.svg, logo-mark.svg, apps/tauri/src-tauri/icons/AppIcon.icon, test/brand-assets.test.ts). Rendered via BrandGlyph (components/brand-glyph.tsx, stone green #2f5a2a + #f4f6f1 or neutral dark #151615/#cfd0cb, light #ecebe6/#202220). User/project tiles use SeededAvatar (lib/avatar-tint.ts, test/avatar-tint.test.ts).

## Dark

- Dark (:root) is default; light uses .light (src/styles/shadcn.css). Neutral elevation steps lighter from sheet -> canvas -> popover; line alpha stays visible; dialog backdrop = 50% black, no blur; --e2/--e3 splice a 5% white top --top highlight (inset 0 1px 0).
- Every new semantic color/surface token must be defined in both .light and :root (shadcn.css).
