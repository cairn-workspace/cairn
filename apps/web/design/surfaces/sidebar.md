# Sidebar and shell

The sidebar is part of the window (L0): it paints no surface of its own, so the window's `--canvas` shows and the first sheet's hairline and shadow fall beside it; the main area sits beside it as its own sheet. Width `--sidebar-w` (240px) by default, dragged between 200 and 400px at its resize edge (C29), folding to an 84px icon rail. Reference shots: t3code, Amp, Linear and Rex. A list is any group of three or more rows that stand for entities (threads, projects, tasks); measure inside the list container (`aside`, the Tasks panel, a `ListCard`).

## Rules

Scope: `apps/web/src/board/sidebar`, `apps/web/src/board/app-sidebar`, `apps/web/src/board/archived-project-bar`, `apps/web/src/board/archive-toast`, `apps/web/src/board/project-`, `apps/web/src/board/desktop-update`, `apps/web/src/board/web-deploy`, `apps/web/src/components/shell/`, `apps/web/e2e/sidebar`, `apps/web/e2e/paper-sidebar`, `apps/web/e2e/board-shell`, `apps/web/e2e/shell-`, `apps/web/e2e/desktop-update`, `apps/web/e2e/collapse-family`, `apps/web/test/sidebar`, `apps/web/test/tasks-sections`, `apps/web/test/attention-title`

| Id | Rule | Check |
|---|---|---|
| L2 | Status in a row is a monochrome glyph or a muted text tag; only the state that needs the user may take the accent: a 6px dot, no number. | M `e2e/paper-sidebar.spec.ts` |
| L3 | No colored letter or tinted tile for a project or type in a list row; a person or agent may carry its `SeededAvatar`. | M `e2e/paper-sidebar.spec.ts` |
| L5 | The sidebar is a list under the pinned Coordinator entry: ungrouped projects, then groups under caption labels; archived projects sit in one folded `已归档` section at the end of the list. | G `test/sidebar-projects.test.ts`, `e2e/sidebar-archived.spec.ts` |
| L7 | The open row carries one subtle emphasis step, never a color change or a hue border. | M `e2e/paper-sidebar.spec.ts` |
| L9 | Geometry: a `--sidebar-w` (240px) sidebar whose top row holds the icon buttons centred on the 25px corner line, a 44px Coordinator entry, 32px project rows on a 34px pitch with 14px labels at x 48, 22px hover actions, a 50px footer whose icons centre on the corner line, and an 84px icon rail when folded. | M `e2e/paper-sidebar.spec.ts` |

## Rows and geometry (L9)

- Width: `--sidebar-w` (240px) by default; the resize edge drags it between 200 and 400px, Arrow keys on the edge step 16px, and double-click resets it to the token and forgets the dragged width. Dragging below 160px or pressing Arrow Left at 200px folds it to the rail; Arrow Right or a double-click on the edge unfolds it.
- Top row (`team-row`, 50px = twice `--corner-line`, so its buttons centre on the 25px line the mac traffic lights sit on): `收起侧边栏` first (after the traffic-light reservation in the mac app), then three icon buttons on the right on a 30px pitch: `切换执行机` (runner menu), `搜索` (⌘K) and `新建项目`. Icons are plate-less ink-2 at rest; the shared press rules paint the square plate. The product name is `sr-only`.
- Coordinator entry: pinned first, 44px tall, the bare spiral (16px, the row's ink) on the projects' icon column at x 20, its latest line under the label; current, it is a 12px rounded rect in the selection-capsule material. 12px separate it from the projects.
- Project rows (Rex's session rows): 32px capsules on a 34px pitch, the bare 16px project glyph in the row's ink in a 20px slot at x 20 (no tile, edge or shadow around any row icon: sidebar, rail, menus, settings nav) and the name at x 48 in ink-2 (ink on hover and when current); hover is a flat 8% fill, the current row the selection capsule. Status lives in the tooltip and `aria-description`; only waiting shows, as the 6px ochre dot (L2). Archived rows add a plate-less Archive glyph.
- Footer (50px): `SidebarAccount` on the left, its avatar centred on the corner line; `WebDeployRefreshButton` (页面已有新版本 · 刷新页面, ⌘R), `DesktopUpdateButton` (checking / available / downloading / ready / error) and `设置` on the right, the last one about 24px from the edge. No usage or computers button.

## The list (L5) and the archived section

- Hierarchy: Coordinator entry → ungrouped active projects → alphabetical project groups. Group headers are caption labels in ink-2 on the tile column; they fold their group and carry a `…` menu (重命名分组, 解散分组).
- States: hover `--sidebar-hover`, press `--sidebar-press`, current `--select-fill` + `--select-edge`. Clicking a row opens `/app?project=<id>&chat=1`; rows reorder by drag or Alt + Arrow keys (A10).
- A project row's trailing `•••` (shown on hover, focus and while open) holds `重命名` (in place, C53), `项目设置` and `归档`. The right drawer keeps the full set: the hero icon and name, and the `高级` tab rows `项目设置`, `移到分组` and `归档` / `取消归档`.
- Archived: one `已归档` disclosure after the last group, shown only when an archived project exists. Folded it shows the count; its open state persists in `cairn.sidebarArchivedOpen`. Each archived row has a `取消归档` hover button; opening one shows the read-only conversation with `archived-project-bar`.

## Folded rail and shell parts

- Folded, the sidebar stays docked as an 84px rail: `展开侧边栏` on top (below the traffic lights in the mac app), the Coordinator's 28px tile, a 44px target per project holding its 20px tile (name in the tooltip), the current one in the capsule material, and `新建项目`, `搜索`, `设置` and the account at the bottom. No hover peek; the state persists in `cairn.sidebar-collapsed`.
- At 1280px and below, opening the right drawer folds the sidebar to the rail for as long as the drawer stays open, unless the user unfolds it by hand.
- At 640px and below the sidebar opens as a full-height drawer from `展开侧边栏` and never folds to the rail.
- Shared primitives in `components/shell/`: SidebarNavRow, SidebarProjectRow, SidebarProjectGroupHeader, SidebarUser, WaitPill, HeaderIconButton, ProjectCard, PhoneTabBar.
