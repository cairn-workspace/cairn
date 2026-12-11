# Sidebar and shell

The sidebar is part of the window (L0): it paints no surface of its own, so the window's `--canvas` shows and the first sheet's hairline and shadow fall beside it; the main area sits beside it as its own sheet. Width `--sidebar-w` (240px) by default, dragged between 200 and 400px at its resize edge (C29), folding to an 84px icon rail. Reference shots: t3code, Amp, Linear and Rex. A list is any group of three or more rows that stand for entities (threads, projects, tasks); measure inside the list container (`aside`, the Tasks panel, a `ListCard`).

## Rules

Scope: `apps/web/src/board/sidebar`, `apps/web/src/board/app-sidebar`, `apps/web/src/board/archived-project-bar`, `apps/web/src/board/archive-toast`, `apps/web/src/board/project-`, `apps/web/src/board/desktop-update`, `apps/web/src/board/web-deploy`, `apps/web/src/components/shell/`, `apps/web/e2e/sidebar`, `apps/web/e2e/paper-sidebar`, `apps/web/e2e/board-shell`, `apps/web/e2e/shell-`, `apps/web/e2e/desktop-update`, `apps/web/e2e/collapse-family`, `apps/web/test/sidebar`, `apps/web/test/tasks-sections`, `apps/web/test/attention-title`

| Id | Rule | Check |
|---|---|---|
| L2 | Status in a row is a monochrome glyph, the small ring spinner while a project runs, or a muted text tag; only the state that needs the user may take colour: a project's 6px ochre dot, no number, and the Coordinator's needs-you count, the one number in the list, in `--count-badge` (D1). | M `e2e/paper-sidebar.spec.ts`, `e2e/sidebar-direction-a.spec.ts` |
| L3 | No colored letter or tinted tile for a project or type in a list row; a person or agent may carry its `SeededAvatar`. | M `e2e/paper-sidebar.spec.ts` |
| L5 | The sidebar is a list under the pinned Coordinator entry: ungrouped projects, then groups under caption labels; archived projects sit in one folded `已归档` section at the end of the list. | G `test/sidebar-projects.test.ts`, `e2e/sidebar-archived.spec.ts` |
| L7 | The open row carries one subtle emphasis step, never a color change or a hue border. | M `e2e/paper-sidebar.spec.ts` |
| L9 | Geometry: a `--sidebar-w` (240px) sidebar whose top row holds the icon buttons centred on the 25px corner line, the Coordinator and every project as one 32px row on a 34px pitch with 14px labels at x 48, the `项目列表` section label between them, 22px hover actions, a 50px footer whose icons centre on the corner line, and an 84px icon rail when folded that keeps every icon at the height it has unfolded and lends its toolbar to the sheet's title row. | M `e2e/paper-sidebar.spec.ts`, `e2e/sidebar-direction-a.spec.ts` |
| L10 | One row is current, and it is the one whose content the sheet shows: none while the sheet says a project was not found. | G `e2e/sidebar-direction-a.spec.ts`, `e2e/board-shell.spec.ts` |

## Rows and geometry (L9)

- Width: `--sidebar-w` (240px) by default; the resize edge drags it between 200 and 400px, Arrow keys on the edge step 16px, and double-click resets it to the token and forgets the dragged width. Dragging below 160px or pressing Arrow Left at 200px folds it to the rail; Arrow Right or a double-click on the edge unfolds it.
- Top row (`team-row`, 50px = twice `--corner-line`, so its buttons centre on the 25px line the mac traffic lights sit on): `收起侧边栏` first (after the traffic-light reservation in the mac app; tooltip `⌘\`), then three icon buttons on the right on a 30px pitch: `切换执行机` (runner menu), `搜索` (⌘K) and `新建项目`. Icons are plate-less ink-2 at rest; the shared press rules paint the square plate. The product name is `sr-only`.
- Coordinator entry (direction A, owner pick 2026-12-11): pinned first, the same 32px row as a project, the bare spiral (16px, the row's ink) on the icon column at x 20 and `Coordinator` at x 48; the needs-you count (`NeedsYouCount`, the phone 任务 tab's badge) at the row's end, its wording `{n} 件等你` in the tooltip and `aria-description`. Position and the section label set it apart, never size.
- Section label: `项目列表` in the drawer's section-label style (`DRAWER_SECTION_LABEL`: caption, ink-2, on the label column), 10px under the Coordinator, so the first project starts at y 128; hidden when the team has no projects.
- Project rows (Rex's session rows): 32px capsules on a 34px pitch, the bare 16px project glyph in the row's ink in a 20px slot at x 20 (no tile, edge or shadow around any row icon: sidebar, rail, menus, settings nav) and the name at x 48 in ink-2 (ink on hover and when current), cut with an ellipsis; hover is a flat 8% fill, the current row the selection capsule. Status lives in the tooltip and `aria-description`; waiting shows as the 6px ochre dot (L2), a running project as the 14px ring spinner in ink-2 at the row's end. Archived rows add a plate-less Archive glyph.
- One row is current (L10): the Coordinator on its own conversation (the drawer's tabs, Schedules included, sit beside it), a project on its conversation, none while the sheet says the project was not found or the list is still loading.
- Footer (50px): `SidebarAccount` on the left, its avatar centred on the corner line; `WebDeployRefreshButton` (页面已有新版本 · 刷新页面, ⌘R), `DesktopUpdateButton` (checking / available / downloading / ready / error) and `设置` on the right, the last one about 24px from the edge. No usage or computers button.

## The list (L5) and the archived section

- Hierarchy: Coordinator entry → ungrouped active projects → alphabetical project groups. Group headers are caption labels in ink-2 on the tile column; they fold their group and carry a `…` menu (重命名分组, 解散分组).
- States: hover `--sidebar-hover`, press `--sidebar-press`, current `--select-fill` + `--select-edge`. Clicking a row opens `/app?project=<id>&chat=1`; rows reorder by drag or Alt + Arrow keys (A10).
- A project row's trailing `•••` (shown on hover, focus and while open) holds `重命名` (in place, C53), `项目设置` and `归档`. The right drawer keeps the full set: the hero icon and name, and the `高级` tab rows `项目设置`, `移到分组` and `归档` / `取消归档`.
- Archived: one `已归档` disclosure after the last group, shown only when an archived project exists. Folded it shows the count; its open state persists in `cairn.sidebarArchivedOpen`. Each archived row has a `取消归档` hover button; opening one shows the read-only conversation with `archived-project-bar`.

## Folded rail and shell parts

- Folded, the sidebar stays docked as an 84px rail built from the same list: each row narrows to a 44×32 capsule centred in the rail, at the height it has unfolded (the section label and group headers keep their space, blank); the archived section stays in the unfolded list. The Coordinator's count moves to the spiral's top right; a waiting project carries the ochre dot and a running one an ink-2 dot at its glyph's lower right. Hover or keyboard focus shows a tooltip with the name and status (`cairn · 1 件进行中`). The rail's top 50px is the traffic lights' place: `展开侧边栏`, `搜索` and `新建项目` move to the start of the sheet's title row (`SheetToolbarSlot`, 28px plates on a 30px pitch centred on the 25px corner line); `设置` and the account stay at the rail's foot. ⌘\ folds and unfolds; no hover peek; the state persists in `cairn.sidebar-collapsed`.
- At 1280px and below, opening the right drawer folds the sidebar to the rail for as long as the drawer stays open, unless the user unfolds it by hand.
- At 640px and below the sidebar opens as a full-height drawer from `展开侧边栏` (or ⌘\) and never folds to the rail.
- Shared primitives in `components/shell/`: SidebarNavRow, SidebarProjectRow, SidebarProjectGroupHeader, SidebarRowTip, NeedsYouCount, SidebarUser, WaitPill, HeaderIconButton, ProjectCard, PhoneTabBar; the row styles `SIDEBAR_ROW` and `SIDEBAR_ROW_RAIL` serve both widths.
