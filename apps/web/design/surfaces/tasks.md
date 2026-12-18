# Tasks panel and task thread

The drawer's Details tab (opened with the drawer toggle) and the Worker view it opens. Reference shots: t3code and Amp and the Claude Duet frames in Claude.ai and Claude Duet.

## Rules

Scope: `apps/web/src/board/tasks-`, `apps/web/src/board/task-`, `apps/web/src/board/thread-`, `apps/web/src/board/use-thread-`, `apps/web/src/board/use-tasks-view`, `apps/web/src/board/use-mark-done`, `apps/web/src/board/use-mark-thread-read`, `apps/web/src/board/work-panel`, `apps/web/src/components/thread/`, `apps/web/src/detail/`, `apps/web/src/schedules/`, `apps/web/e2e/detail-`, `apps/web/e2e/schedules-`, `apps/web/test/tasks-`, `apps/web/test/task-`, `apps/web/test/thread-`, `apps/web/test/can-mark-done`

| Id | Rule | Check |
|---|---|---|
| C10 | A row that stands for work shows state and age, grouped by what needs the user; per-surface details live in the surface files. | M `e2e/chief-home-tasks-panel.spec.ts` (C10) |

## Tasks panel

- TaskRow (thread/task-row.tsx): single quiet line grouped by owner attention; shows its square mark (state), title and, on the title's line, its age (compact `20m`, `3h`, `2d`, or the day a done task finished; a question row ages from when it was asked); "word · what -> where · age" is its tooltip and description, and a row waiting on the owner adds what waits on a second line in ink-2; then a single tree-elbow line beneath for PRs (#n - state / N 个已合并, tokens --pr-open, --pr-pending, --pr-failed, --pr-merged). Ticking rows shows a floating bar in the popover material: 已选 N 个 · 完成 · ×.
- Details (the drawer's 详情 tab, board/tasks-panel.tsx): the active sections (待你回答, 进行中) with counts when present, then the 接下来 and 已完成 folds, closed by default; no empty-active placeholder line. No add field: a task starts from the Coordinator conversation, and the desktop New Task item focuses its composer.
- Schedules are a page of the drawer's 详情 tab (详情 → 定时; the old ?pane=memory&tab=scheduled link lands there); the scheduled row menu offers 打开任务, 立即运行, 暂停定时, 编辑, 删除…, plus 新建定时.
- 新建定时 and a schedule row (or its 编辑) open one M dialog (`schedules/schedule-dialog.tsx`, 18px title: 新建定时 or the task's title). Editing starts with 下次运行 / 上次运行. One grey `SettingsCard` holds 任务 (new only), 频率 and the rows that frequency needs, label left and control right as in Settings: 日期 or 开始日期 (单次, 每周) in the app calendar (`components/date-picker.tsx`; past days are off, the week starts on Monday), 时间 (分钟 for 每小时) with the time zone under its label, Cron 表达式, or Webhook 地址 (保存后生成 before the first save; afterwards the masked address under the label and 轮换地址). 频率 is one Select grouped 按时间 (单次, 每小时, 每天, 工作日, 每周, 自定义 Cron) and 按事件 (任务事件, Webhook). One quiet line under the card says how a cron or 任务事件 runs, or carries the cron error. 提示词 and 预检命令 follow; the precheck, the on-the-hour delay and the webhook explanation sit behind InfoTips (T4). The foot's left side carries 这条定时已被删除, the save error, or why 保存 is off (先选择任务, Cron 表达式有误, 先填写提示词); otherwise it holds the 打开任务 link while editing. Recent runs close the body. A new webhook's address shows once, in its own confirm dialog.

## Task (Worker) view

- Above 1100px (`usePanelDocked`), opening a task from Details docks `board/task-stream-view.tsx` as a sibling sheet in the middle between Coordinator and the stationary Details drawer (`SidePanel docked`, `dockedThreadLayout` taking 440–600px inline or floating when Coordinator would drop below 400px), keeping the Details row highlighted (`aria-current`) and toggling closed on clicking the same row or its header close (`×`). At 1100px and below (or from a chat mention when Details is closed), `board/task-stream-view.tsx` replaces the drawer content (`?pane=tasks&task=<id>`): single-row `DrawerHead` with back/title/model/status chip, then `WorkerConversation` and its composer (`POST /api/oar/sessions/:id/input`).
- Made (详情 → 成果, board/made-list.tsx): each kind group is one card of rows (V20), no carousel. A row leads with a 40px slot holding the page or image thumbnail, else the file type icon (FileTypeIcon from the file name) or the kind's icon; then the title on one line and, under it, time · source in ink-2, wrapped rather than truncated, with the lock when private. In the drawer the 全部 / 已归档 tabs and search stay pinned while the groups scroll under them.
