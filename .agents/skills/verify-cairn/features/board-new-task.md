# New task (board)

A task starts from the Coordinator conversation: the drawer has no add field (the 3-column port, bdbb65f0f, removed it). The desktop menu's New Task item (`useDesktopMenu('new-task')`, ⌘N in the Mac app, Ctrl+Alt+N globally) opens the Coordinator conversation with the composer focused. A saved task (`POST /api/projects/:id/todos`, the same API the Coordinator's create-task tool uses; `start: false` leaves it in `接下来`) shows in the drawer's Details tab: the active sections first, then the `接下来` and `已完成` folds.

## Sub-features

- `board-render` the home surface (`data-testid="home-c"`) renders with the drawer toggle (`drawer-toggle`) in the pane header.
- `newtask-open` the desktop menu's new-task item lands on the Coordinator conversation with `chief-composer-input` focused (e2e `hotkeys.spec.ts`, "the Mac app menu …").
- `newtask-placeholder-title` the placeholder title = the first non-empty line of the body, <= 50 characters + ellipsis on overflow (server-derived, shared `derivePlaceholderTitle`).
- `newtask-persist` the row's triple truth: visible under the Details `接下来` fold (`details-fold-next-toggle`, rows in `[data-section="up_next"]`) + a `GET /api/todos` row + a SQLite `todo` table row.

## How to get to it (user POV)

- The Coordinator composer (`chief-composer-input` inside `home-c`) creates tasks through a Coordinator turn, which needs an agent. Without a model, save through the todos API and check the drawer.
- Driving (`vp.mjs list board-new-task` lists all cases and usage):
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive board-new-task new-task`: seeds one project, saves a task through `POST /api/projects/:id/todos` with `start: false`, opens the drawer and its `接下来` fold: row in `up_next` + API + SQLite.
  - Cases judged stale and refusing to run without `--force` (the refusal prints the reason): `vp.mjs drive board-new-task board` (the board-title element it waits for was deleted with #1375).

## Driving it with verify-cairn

Preconditions:

- `launch.mjs` stack up (fresh DB), `doctor.mjs` fully PASS.

- **Home surface.** Seed one project (`POST /api/projects` with a `hosted` repoKind), open `/app`; `home-c` renders with `drawer-toggle` in the pane header. Evidence `01-board-before.png`.
- **New task.** `POST /api/projects/:id/todos` (`start: false`) -> `drawer-toggle` -> the `任务` panel (`aside[aria-label="任务"]`) -> `details-fold-next-toggle`. Run `node <skill>/scripts/drive.mjs new-task`. It walks the chain: the row lands in `[data-section="up_next"]` with title = first line -> `GET /api/todos` finds that title with `phase=todo` -> SQLite `SELECT id,title,phase,seqNum FROM todo WHERE title=?` hits. Evidence `01-board-before.png` / `02-new-task-row.png` + `result.json` (including the apiTodo/dbTodo fields).
- **Persistence (reload).** Reload `/app`, open the drawer and the `接下来` fold: the same row title is still there.

## Gotchas

- Wait for the `GET /api/bootstrap` (or `GET /api/projects`) response before opening the drawer so the task list has loaded.
- Assert with `[data-section="up_next"] [data-slot="task-row-title"]` inside the `任务` panel after opening the `接下来` fold; do not guess by order or coordinates.
- The API/DB assertions must align with the same title on the panel — **the title is derived from the body's first line** (placeholder title), the probe's body first line carries a timestamp to avoid colliding with leftover data (a fresh DB theoretically has no leftovers, what it guards against is a reused old stack).
- An agent backfill (`set_task_meta`) changes the title to the LLM's summary once the task starts — verifying "the title changes after start" belongs to the live chain with a daemon; this feature only pins the placeholder state.
