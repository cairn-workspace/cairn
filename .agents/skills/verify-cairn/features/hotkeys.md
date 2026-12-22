# Hotkey group (new task C + Space opens chief + drawer open-state N)

Pressing `C` on any shell page (outside input state) opens the new-task dialog — the sidebar `新任务` row's action entry (Plus icon + a C badge in `sidebar-kbd`, the upstream todos.dev shape) and the hotkey share the same opener; pressing `⌘J` summons the chief drawer with the focus landing in the draft box (the dialog-family autofocus rule; since #442 ⌘J replaces Space, Space returns to its native semantics). Guard rules: in input state (input/textarea/select/contenteditable) neither key fires; in interaction state (button/a/role family) Space keeps its native activation semantics; modifier combos (⌘C, Ctrl+Space for the input method) pass through. The key changes from N to C at XMON-41 (`n` no longer opens a surface, consistent across lowercase and Shift states); #645 brings N back in **drawer scope** — bare `N` with the drawer open = the header + (new theme), the closed-state listener is not on the window (XMON-37's global-retirement rule still holds).

## Sub-features

- `hotkeys-new-task` C opens `.new-task-dialog`: the board goes through this page's dialog (save lands a local card), the project page through its own page dialog (save anchors the route's project, PageShell's `onNewTask` passes through), other routes go through the AppSidebar-internal global dialog (`useNewTaskSurface`, the same live save path). The sidebar row click = the same opener.
- `hotkeys-chief-wake` `⌘J` opens `.chief-drawer` + `[data-testid="chief-composer-input"]` holds focus; ⌘J toggles it closed (the chief-overlay rule: Esc does not close the window; since #442 Space is no longer the summon key). The next open/close state lives only in `apps/web/src/overlay/gesture-machine.ts` (#1267). The drawer is a single instance resident-mounted with the root layout (the resident-overlay rule, hidden-but-mounted when closed) — the open criterion = visibility, not DOM count.
- `hotkeys-kbd-hint` (#468) the FAB's `⌘J` hover tip: the `.kbd-hint` class retires with #983/#1004/#1008, the carrier = the registry Tooltip + Kbd composition — trigger = `button[aria-label="总管"]`, shell = `[data-slot="tooltip-content"]`, keycap = `[data-slot="kbd"]` inside the shell. Rest = the tooltip not mounted; hovering the parent control floats it out. Three placement variants: above (the FAB family) / right (rail rows) / below (#645's drawer header row — the header hugs the viewport top, above would fall off-screen).
- `hotkeys-chief-new-thread` (#645) bare `N` with the drawer open = the header + new theme (same handler as the button: trigger + close the switcher popover). The scope gate = `useHotkey`'s enabled parameter (the closed-state listener is not on the window); the guard = the _plain_ input-state rule (**without** the drawer-internal exemption for ⌘J: the drawer's autofocus lands on the composer, an `n` while focused goes to the typist). The button carries a `KbdHint` N hover tip (below) + `aria-keyshortcuts="N"`.
- `hotkeys-guards` input-state / interaction-state negatives: with the search-panel input focused, C/Space do not misfire and characters enter the box normally; with a button focused, Space natively activates the button (no hijacking).

## How to get to it (user POV)

- The expanded sidebar `新任务` row (`button.sidebar-row` carrying the `新任务` copy; the row has no C badge since #1733).
- Keyboard: `C` on any page (outside input state); `⌘J` summons the chief drawer.
- Driving (`vp.mjs list hotkeys` lists all cases and usage):
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive hotkeys hotkeys-chain`: C opens the new task, Space summons the chief, input-state guards.
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive hotkeys newtask-key-c`: the new key C opens the dialog, the old key N does not (positive-negative pairs).

## Driving it with verify-cairn

Preconditions:

- `launch.mjs` stack up + `doctor.mjs` fully PASS. No seeding needed (save auto-creates `默认项目` when there is no project, same rule as board-new-task).

- **Full chain.** Run `node <skill>/scripts/drive-hotkeys.mjs`. Chain: the sidebar row + badge assertions -> the row click opens / Esc closes -> C opens (the title box holds focus) -> fill and save -> the FAB's `⌘J` tip (registry Tooltip+Kbd: not mounted at rest + hover keycap `⌘J`) -> the ⌘K input-state negative (`c ` enters the box, no dialog/drawer; the #1166/#1181 carrier = the role dialog `搜索` scope's textbox) -> `⌘J` opens the drawer (the draft box holds focus; ⌘J toggles it closed) -> on /app/schedules C opens the global dialog and saves. Truth: `GET /api/todos` two rows (board surface + schedules surface) + two SQLite `todo` table rows. Evidence `01..04-*.png` + `02b-fab-tooltip.png` + `result.json` (the titles field).

- **Key-dedicated test (XMON-41).** Run `node <skill>/scripts/drive-newtask-key.mjs [old key]`. Positive-negative pairs run against the same page state: c opens (`.new-task-dialog` + `.new-task-spec` focused) / the old key `n` x5 never opens once, one pair per each of the three render paths (board page / project page / schedules global), plus the input-state guard (`c` enters the box without opening a surface), the sidebar row-click entry, and the full chain "c opens the surface -> save -> API + SQLite dual rows". The old-commit stack takes `--expect=old` to invert expectations, proving the "same scenario" set did not drift with the key change.

## Gotchas

- **The first hotkey press may land before hydration** (the listener registers in a passive effect): the probe's `pressUntil` re-presses until the target is visible; both keys are open-only (not toggles), re-pressing is idempotent.
- The fixture-surface regression (guards / badge / two paths) lives in `apps/web/e2e/hotkeys.spec.ts`, not through this probe.
- **`.kbd-hint`'s visibility flipped on the first frame of the transition** (historical note: before `.kbd-hint` retired, a single `isVisible()` within the 120ms `transition-[opacity,visibility]` after hover read hidden at progress 0, the #645 probe measured one FAIL); floating-out assertions always go through `waitFor({ state: 'visible' })` (= the retry rule of e2e `expect().toBeVisible()`) — equally applicable under the registry Tooltip form (both the tooltip mount and the entry animation happen in async frames).
