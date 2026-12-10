# Sidebar and shell

The sidebar is part of the window (L0): it paints no surface of its own, so the window's `--canvas` shows and the first sheet's hairline and shadow fall beside it; the main area sits beside it as its own sheet. Width `--sidebar-w` (240px) by default, dragged between 200 and 400px at its resize edge (C29), folding to an 84px icon rail. Reference shots: t3code, Amp, Linear and Rex. A list is any group of three or more rows that stand for entities (threads, projects, tasks); measure inside the list container (`aside`, the Tasks panel, a `ListCard`).

## Rules

Scope: `apps/web/src/board/sidebar`, `apps/web/src/board/app-sidebar`, `apps/web/src/board/archived-project-bar`, `apps/web/src/board/archive-toast`, `apps/web/src/board/project-`, `apps/web/src/board/desktop-update`, `apps/web/src/board/web-deploy`, `apps/web/src/components/shell/`, `apps/web/e2e/sidebar`, `apps/web/e2e/paper-sidebar`, `apps/web/e2e/board-shell`, `apps/web/e2e/shell-`, `apps/web/e2e/desktop-update`, `apps/web/e2e/collapse-family`, `apps/web/test/sidebar`, `apps/web/test/tasks-sections`, `apps/web/test/attention-title`

| Id | Rule | Check |
|---|---|---|
| L2 | Status in a row is a monochrome glyph or a muted text tag; only the state that needs the user may take the accent: a 6px dot, no number. | M `e2e/paper-sidebar.spec.ts` |
| L3 | No colored letter or tinted tile for a project or type in a list row; a person or agent may carry its `SeededAvatar`. | M `e2e/paper-sidebar.spec.ts` |
| L5 | The sidebar is a tree under the Coordinator row: ungrouped projects, then group folders; archived projects sit in one folded `已归档` section at the end of the list. | G `test/sidebar-projects.test.ts`, `e2e/sidebar-archived.spec.ts` |
| L7 | The open row carries one subtle emphasis step, never a color change or a hue border. | M `e2e/paper-sidebar.spec.ts` |
| L9 | Geometry: a `--sidebar-w` (240px) sidebar whose top row holds the icon buttons centred on the 25px corner line, 14px labels, 22px hover actions, a 52px footer, and an 84px icon rail when folded. | M `e2e/paper-sidebar.spec.ts` |

## Rows and geometry (L9)

- Width: `--sidebar-w` (240px) by default; the resize edge drags it between 200 and 400px, Arrow keys on the edge step 16px, and double-click resets it to the token and forgets the dragged width. Dragging below 160px or pressing Arrow Left at 200px folds it to the rail; Arrow Right or a double-click on the edge unfolds it.
- Top row (`team-row`, 50px = twice `--corner-line`, so its buttons centre on the 25px line the mac traffic lights sit on): the traffic-light reservation on the left, then three icon buttons on the right: `切换执行机` (runner menu), `搜索` (⌘K) and `新建项目`. The product name is `sr-only`.
- Coordinator row: pinned first, a 40px tile with the spiral, its latest line underneath.
- Project rows: a 40px neutral tile with the project glyph, the name over one line of its latest message or status, 58px rows with 2px gaps; the waiting state lives in that status line and in the row's `aria-description`. Archived rows are 34px one-line rows.
- Footer (52px): `SidebarAccount` on the left; `WebDeployRefreshButton` (页面已有新版本 · 刷新页面, ⌘R), `DesktopUpdateButton` (checking / available / downloading / ready / error) and `设置` on the right. No usage or computers button.

## The tree (L5) and the archived section

- Hierarchy: Coordinator row → ungrouped active projects → alphabetical project groups. Group headers fold their group and carry a `…` menu (重命名分组, 解散分组).
- States: hover `--sidebar-hover`, selected `--sidebar-active`, labels stay ink. Clicking a row opens `/app?project=<id>&chat=1`; rows reorder by drag or Alt + Arrow keys (A10).
- Project actions live in the right drawer: the hero icon and name (rename in place, C53), and the `高级` tab rows `项目设置`, `移到分组` and `归档` / `取消归档`. Rows carry no `…` menu.
- Archived: one `已归档` disclosure after the last group, shown only when an archived project exists. Folded it shows the count; its open state persists in `cairn.sidebarArchivedOpen`. Each archived row has a `取消归档` hover button; opening one shows the read-only conversation with `archived-project-bar`.

## Folded rail and shell parts

- Folded, the sidebar stays docked as an 84px rail: the Coordinator tile, one 44px tile per project (name in the tooltip), and `新建项目`, `搜索`, `设置` and the account at the bottom. No hover peek; the state persists in `cairn.sidebar-collapsed`.
- At 1280px and below, opening the right drawer folds the sidebar to the rail for as long as the drawer stays open, unless the user unfolds it by hand.
- At 640px and below the sidebar opens as a full-height drawer from `展开侧边栏` and never folds to the rail.
- Shared primitives in `components/shell/`: SidebarNavRow, SidebarProjectRow, SidebarProjectGroupHeader, SidebarUser, WaitPill, HeaderIconButton, ProjectCard, PhoneTabBar.
