---
colors:
  canvas: '#f4f4f4'; sheet: '#fbfbfb'; card: '#ffffff'; popover: '#ffffff'; select: '#f5f6f7'; group: 'rgb(0 0 0 / 0.03)'; hover: 'rgb(105 109 113 / 0.08)'; divider: 'rgb(0 0 0 / 0.07)'; line: 'rgb(0 0 0 / 0.12)'; field: '#8a8b8f'
  ink: '#1f2328'; ink-2: '#5f6165'; ink-3: '#848589'; icon: '#5f6165'; primary: '#0062f6'; on-primary: '#ffffff'; focus: '#0062f6'; link: '#0667d8'; danger: '#c41e2a'
  attention: '#9a6500'; attention-text: '#855700'; on-attention: '#ffffff'; attention-hover: '#f7ecd2'; count-badge: '#0062f6'; count-badge-ink: '#ffffff'; menu-hover: 'rgb(0 0 0 / 0.08)'; menu-press: 'rgb(0 0 0 / 0.15)'; search-field: 'rgb(31 35 60 / 0.1)'; tooltip: '#f2f2f3'; backdrop: 'rgb(0 0 0 / 0.4)'
  running: '#116329'; running-text: '#116329'; running-bar: '#116329'; running-track: '#e5e5e5'; danger-line: '#d98c7d'; pebble-waiting: '#d49a1c'; pebble-review: '#5379a0'
  pebble-working: '#116329'; pebble-idle: '#848589'; pebble-resolved: '#c7c8cb'; tint-working: '#e6effc'; tint-working-soft: '#f2f7fd'; tint-working-ink: '#0667d8'
  tint-wait: '#f3e6c8'; tint-wait-soft: '#f8efdc'; tint-wait-ink: '#6e4900'; tint-quiet: '#ebebec'; tint-quiet-soft: '#ededed'; tint-quiet-ink: '#5f6165'; tint-fail: '#fee9e7'; tint-fail-soft: '#fff3f2'; tint-fail-ink: '#c41e2a'
colors-dark:
  canvas: '#121212'; sheet: '#191919'; card: '#242424'; popover: '#2e2e2e'; select: '#383838'; group: 'rgb(255 255 255 / 0.03)'; hover: 'rgb(255 255 255 / 0.05)'; divider: 'rgb(255 255 255 / 0.06)'; line: 'rgb(255 255 255 / 0.1)'; field: '#7c7c7a'
  ink: '#ededec'; ink-2: '#b4b4b2'; ink-3: '#7c7c7a'; icon: '#b4b4b2'; primary: '#1c63c7'; on-primary: '#ffffff'; focus: '#4cabff'; link: '#4cabff'; danger: '#ffa39c'
  attention: '#ebb550'; attention-text: '#ebb550'; on-attention: '#1a1404'; attention-hover: '#33290f'; count-badge: '#1c63c7'; count-badge-ink: '#ffffff'; menu-hover: 'rgb(255 255 255 / 0.08)'; menu-press: 'rgb(255 255 255 / 0.15)'; search-field: 'rgb(255 255 255 / 0.1)'; tooltip: '#2e2e2e'; backdrop: 'rgb(0 0 0 / 0.5)'
  running: '#3fb950'; running-text: '#3fb950'; running-bar: '#3fb950'; running-track: '#2c2c2c'; danger-line: '#8c4a3e'; pebble-waiting: '#e0a838'; pebble-review: '#7fa3cc'
  pebble-working: '#3fb950'; pebble-idle: '#7c7c7a'; pebble-resolved: '#424241'; tint-working: '#142134'; tint-working-soft: '#111a29'; tint-working-ink: '#4cabff'
  tint-wait: '#3d3014'; tint-wait-soft: '#2e2510'; tint-wait-ink: '#f2cf86'; tint-quiet: '#2a2a29'; tint-quiet-soft: '#262626'; tint-quiet-ink: '#a8a8a6'; tint-fail: '#2e2125'; tint-fail-soft: '#241a1d'; tint-fail-ink: '#ffa39c'
typography:
  greeting: { fontFamily: serif, fontSize: 32px, fontWeight: '600', lineHeight: '38px' }; title: { fontFamily: display, fontSize: 18px, fontWeight: '600', lineHeight: '24px' }; body: { fontFamily: sans, fontSize: 16px, fontWeight: '400', lineHeight: '22px' }
  reply: { fontFamily: reply, fontSize: 16px, fontWeight: '400', lineHeight: '30px' }; ui: { fontFamily: sans, fontSize: 14px, fontWeight: '400', lineHeight: '20px' }; chat: { fontFamily: sans, fontSize: 14px, fontWeight: '400', lineHeight: '22px' }
  code: { fontFamily: mono, fontSize: 13px, fontWeight: '400', lineHeight: '20px' }; caption: { fontFamily: sans, fontSize: 12px, fontWeight: '500', lineHeight: '18px' }
fonts:
  serif: var(--font-source-serif); display: var(--font-display); sans: var(--font-sans); mono: var(--font-mono); reply: var(--font-songti-serif)
rounded:
  mark: 4px; tile: 6px; control: 8px; sheet: 10px; card: 12px; window: 18px; pill: 9999px
spacing:
  grid: 4px; card-padding: 12px 14px; column-gap: 16px; board-padding: 18px 24px; header-height: 56px; sidebar-width: 240px; sheet-inset: 8px; sheet-gap: 8px; corner-line: 25px; row-height: 32px; row-pitch: 34px; menu-row-height: 32px; dialog-s: 400px; dialog-m: 480px; dialog-l: 640px
---

# Cairn web design

The single entry for UI work. Scope: the desktop app and the browser on a desktop, 800px and up (the Tauri window's minimum). The phone layout at 640px and below is frozen: neither designed for nor accepted. The frontmatter holds the tokens; `/design.html` (`pnpm --filter @cairn/web dev`) is the living style guide that renders them on the real CSS (`src/styles/shadcn.css`). `node scripts/gates/design-rules-for.mjs <paths>` prints the rule rows that apply to the paths you touch (this file plus the matching surface files). Inventory of every dialog, popover and route, captured and graded: `.agents/skills/ui-inventory-cairn/SKILL.md`. Primitive manifest: `src/components/ui/INVENTORY.md`.

## Surfaces

| Surface | Rules & spec | Reference products | Owns |
|---|---|---|---|
| Foundation | `apps/web/design/surfaces/foundation.md` | — | direction, colors, type, spacing, icons, brand, copy, a11y, dark |
| Coordinator chat | `apps/web/design/surfaces/conversation.md` | Claude.ai, Claude Duet | home shell, channel glyph, channels, bubbles, composer, trace, questions, approvals |
| Tasks & thread | `apps/web/design/surfaces/tasks.md` | t3code, Amp | Tasks panel, task thread panel, task detail, engine run |
| Sidebar & shell | `apps/web/design/surfaces/sidebar.md` | t3code, Amp, Linear, Rex | sidebar list, rows, top row, archived section, rail, shell |
| Settings & models | `apps/web/design/surfaces/settings.md` | Amp, t3code | settings list, forms, segmented controls, routing, pickers, diagnostics |
| Computers | `apps/web/design/surfaces/computers.md` | Amp settings | computers panel |
| First run | `apps/web/design/surfaces/first-run.md` | Amp | two-step setup before first project (C9) |
| Chrome & menus | `apps/web/design/surfaces/chrome.md` | — | buttons, SidePanel, empty state, dialogs, menus, submenus, ⌘K, slash/@ |
| Motion & texture | `apps/web/design/surfaces/motion.md` | — | motion table, reduced motion, growth, texture |

## Rules

Scope: `apps/web/`

A row stays only while it changes output. Its check names the test that carries its id, or `H` for a human check against screenshots.

| Id | Rule | Check |
|---|---|---|
| P2 | A change to a main surface is built in the real app and shown as real rendered before/after screenshots (P7). When the layout direction is open, build each direction on its own branch in the real app, screenshot each, and the owner picks; delete the other branches. Small changes (a button, wording, spacing) are built directly. | H |
| P3 | Acceptance covers every state a touched component can reach: empty, loading, failure, offline, rate-limited, long content, pending question, 800px and dark; seed what the stack cannot produce and label it fixture. Nothing scrolls sideways at 800px. | H |
| P7 | Visual changes are accepted by real rendered pixels: before/after screenshots of the P3 states at 1440px and 800px in light and dark, never by computed styles or source reading alone. | H |
| P8 | When a visual or motion effect is hard to optimize by words alone, parameterize its variables and expose an interactive GUI tuner in preview / `/design.html` (never shipping dev sliders in production UI) so the owner can dial parameters directly or describe exact knobs. | H |
| P9 | Embedded dimension-switching panels (e.g. charts, usage views, provider/account details) keep a fixed container height with internal scrolling so switching dimensions never causes outer layout shift. | H |

## Which component to use

| Surface to build | Use | Do not |
|---|---|---|
| Button / icon button | `components/ui/button.tsx` | Do not write a new `<button>` + homemade classes |
| Input (with button/icon: `components/ui/input-group.tsx`) / multi-line input | `components/ui/input.tsx` / `components/ui/textarea.tsx` | Do not place a bare `<input>` / `<textarea>` (except deliberate-native markings); do not stuff a bare `Input` into a homemade composition box |
| Task-status chip (five states), and the colour of any task status (glyph, word, pill) | `components/ui/status-chip.tsx` (`StatusChip`; `statusToneInk` / `statusTonePill` for a glyph or word elsewhere) | Do not write a new `.chip--*` class family or a status colour class at the call site |
| Switch / tabs | `components/ui/switch.tsx` / `components/ui/tabs.tsx` | — |
| Count / label pill | `components/ui/badge.tsx` (the status color family) | The five task states go through `status-chip.tsx`; do not mix the two vehicles |
| Empty state | `components/ui/empty.tsx` | Do not hand-write an empty-state copy block per site |
| Confirm / regular dialog | `components/ui/alert-dialog-shell.tsx` / `components/ui/dialog-shell.tsx`; a delete, remove or revoke confirm is `overlay/delete-confirm.tsx` (V42) | Do not hand-roll `OverlayMount` + `useEscClose`; do not put the name or the warning in a confirm's title |
| Search or filter field | `components/ui/search-field.tsx` (`SearchField` + `SearchInput`, `head` inside a floating panel) | Do not tint, outline or pad an `Input` into a search box |
| Anchored floating surface (dropdown / menu / popover) | `dropdown-menu.tsx` (menu family) / `popover.tsx` (panel family, cross-component anchoring via the Content's `anchor`) / `dialog.tsx` (centered modal family) | Do not build a homemade positioning shell |
| Single-select dropdown (pick one value) | `components/ui/select.tsx` (registry compound family) | Do not use the native `<select>`, do not hand-write trigger-button + popup per surface |
| Checkbox | `components/ui/checkbox.tsx` | Do not place a bare `<input type="checkbox">` |
| Resting box (card / settings block) | `components/settings-list.tsx` (`SettingsCard` + `SettingsRow`; `CARD_RADIUS_CLS` for other card-like surfaces) | Do not start a new hand-written `.xxx-card` class — a resting box is the `group` tint (`bg-group`, a 3% ink step on the sheet, as Rex Settings groups) + `--radius-card`, with no ring, no shadow and no lines between its rows |
| Layout block (container wanting its own skin) | `components/ui/card.tsx` (layout shell; consumers override `ring-0` / `py-0` / radius) | Do not use it as a visual primitive; a real card is a per-face class family |
| Avatar | `components/ui/seeded-avatar.tsx` (picture, else tinted initial, else fallback; sizes via `className="size-N"`) | Do not use `avatar.tsx` directly |
| Form row composition | `components/ui/field.tsx` (`FieldGroup` + `Field` + `FieldLabel`) | Do not hand-arrange forms with `div` + `space-y-*` / `grid gap-*` |
| Hover info bubble / divider | `components/ui/tooltip.tsx` / `components/ui/separator.tsx` | Do not use `<hr>` / `border-t` divs for a divider |
| Shortcut hint chip | `tooltip.tsx` + `kbd.tsx` (`Kbd` inside `TooltipContent`) | Do not hand-write absolute positioning + show/hide; key caps in body text use `kbd.tsx` |
| An account or plan, anywhere (Settings rows, the runner switcher, a task's account menu, the sign-in result, the sync dialog) | `components/accounts/account-row.tsx` (`AccountLine` for a row, `AccountTitle` for a heading, `AccountVendorLabel` over a vendor's rows, `AccountEmptyLine` when a host has none) | Do not word an account's name, plan or state elsewhere; `test/provider-detail-single-renderer.test.ts` keeps `planBadgeLabel`, `accountStateWord`, `accountIdentityNote` and `.plan` inside the row |
| A provider's detail (subscription or API key) | `resources/provider-detail.tsx` (`ProviderDetail`, a closed `kind: 'subscription' \| 'key'` source) drawn by `components/providers/provider-detail-frame.tsx` (head, 账号, and 模型 for an API key) | Do not give a vendor its own pane, cards or effort list; the same test keeps `ProviderDetail` the only child of `ProviderPanel` |
| Toast / lightweight failure feedback | `toast.*` (`components/ui/toaster.tsx` at App root) | Do not swallow mutation errors; surfaces with an in-surface error canon keep going in-surface and do not stack toast |
