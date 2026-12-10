# Sidebar and shell

Owner-reviewed sidebar prototype, measured against the Claude Duet recording (1 CSS px = 1.47 frame px). 220px wide on `--sidebar-surface` (the page `sheet`), one `--border` hairline to the main area. Reference shots: t3code, Amp and Linear. Source: the owner's reference-versus-ours review (#3144) against Amp and t3code. A list is any group of three or more rows that stand for entities (threads, projects, tasks); measure inside the list container (`aside`, the Tasks panel, a `ListCard`).

## Rules

Scope: `apps/web/src/board/sidebar`, `apps/web/src/board/app-sidebar`, `apps/web/src/board/archived-project-bar`, `apps/web/src/board/archive-toast`, `apps/web/src/board/project-`, `apps/web/src/board/desktop-update`, `apps/web/src/board/web-deploy`, `apps/web/src/components/shell/`, `apps/web/e2e/sidebar`, `apps/web/e2e/paper-sidebar`, `apps/web/e2e/board-shell`, `apps/web/e2e/shell-`, `apps/web/e2e/desktop-update`, `apps/web/e2e/collapse-family`, `apps/web/test/sidebar`, `apps/web/test/tasks-sections`, `apps/web/test/attention-title`

| Id | Rule | Check |
|---|---|---|
| L2 | Status in a row is a monochrome glyph or a muted text tag; only the state that needs the user may take the accent: a 6px dot, no number. | M `e2e/paper-sidebar.spec.ts` |
| L3 | No colored letter or tinted tile for a project or type in a list row; a person or agent may carry its `SeededAvatar`. | M `e2e/paper-sidebar.spec.ts` |
| L5 | The sidebar is a tree under the Coordinator row: ungrouped projects, group folders, `新建项目`; pinned rows above the footer; archived projects on the flat page. | G `test/sidebar-projects.test.ts`, `e2e/sidebar-archived.spec.ts` |
| L7 | The open row carries one subtle emphasis step, never a color change or a hue border. | M `e2e/paper-sidebar.spec.ts` |
| L9 | Row geometry copies the measured reference: 34px rows on a 36px pitch, 14px labels, 22px hover actions, no collapsed rail, a 56px footer. | M `e2e/paper-sidebar.spec.ts` |

## Rows and geometry (L9)

- 220px width, 34px rows on a 36px pitch, 8px horizontal inset, 6px --cds-radius-md (compact, text-ui).
- Footer: sidebar-account (SidebarAccount), usage dialog trigger (7/30/90-day token breakdown), conditional WebDeployRefreshButton (页面已有新版本 · 刷新页面, ⌘R), and desktop DesktopUpdateButton (checking/available/downloading/ready/error). No computers button in footer (top-right laptop icon on Coordinator home owns apps/web/design/surfaces/computers.md).

## The tree (L5) & Archived view

- Brand row: 48px with inset --border hairline, 28px PanelLeft collapse button (收起侧边栏, ⌘K), and the `text-title leading-none` wordmark.
- Hierarchy & guides (L8): Coordinator root row -> ungrouped active projects -> alphabetical project groups (--tree-line 1px vertical stem with 4px bend at x=22). 定时 (Clock, /app/schedules) sits pinned cleanly with aria-current.
- States & menu: hover --sidebar-hover, selected --sidebar-active, labels stay ink. Clicking opens /app?project=<id>&chat=1; … opens min-168px --radius-popover --e2 menu (重命名, 项目设置, 移到分组, 归档 / 解散分组 / 取消归档).
- Filter: Coordinator filter menu (状态 › 进行中 / 已归档 / 全部, persisted in cairn.sidebarProjectFilter). 已归档 shows archived view with InfoTip and unarchive actions (没有已归档的项目, ‹ 进行中); 全部 marks archived rows with subtle Archive tag in ink-2.

## Collapsed, peek & Shell parts

- Collapsed leaves no icon rail (prior art: Sentry/Plane/GitLab peek): hovering edge reveals floating --e3 peek sheet with --dur-fast transition and 展开侧边栏 button.
- Shared primitives in components/shell/: SidebarNavRow, SidebarProjectRow, SidebarProjectGroupHeader, SidebarUser, WaitPill, HeaderIconButton, ProjectCard, PhoneTabBar. Main pane sits flat on background beside --border divider.
