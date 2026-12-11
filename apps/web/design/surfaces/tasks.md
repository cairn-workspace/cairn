# Tasks panel and task thread

The drawer's Details tab (opened with the drawer toggle) and the Worker view it opens. Reference shots: t3code and Amp and the Claude Duet frames in Claude.ai and Claude Duet.

## Rules

Scope: `apps/web/src/board/tasks-`, `apps/web/src/board/task-`, `apps/web/src/board/thread-`, `apps/web/src/board/use-thread-`, `apps/web/src/board/use-tasks-view`, `apps/web/src/board/use-mark-done`, `apps/web/src/board/use-mark-thread-read`, `apps/web/src/board/work-panel`, `apps/web/src/components/thread/`, `apps/web/src/detail/`, `apps/web/src/schedules/`, `apps/web/e2e/detail-`, `apps/web/e2e/schedules-`, `apps/web/test/tasks-`, `apps/web/test/task-`, `apps/web/test/thread-`, `apps/web/test/can-mark-done`

| Id | Rule | Check |
|---|---|---|
| C10 | A row that stands for work shows state and age, grouped by what needs the user; per-surface details live in the surface files. | H |

## Tasks panel

- TaskRow (thread/task-row.tsx): single quiet line grouped by owner attention; shows status glyph, title, "word · what -> where · age" in ink-2, and a single tree-elbow line beneath for PRs (#n - state / N 个已合并, tokens --pr-open, --pr-pending, --pr-failed, --pr-merged). Ticking rows shows a floating bar in the popover material: 已选 N 个 · 完成 · ×.
- Details (the drawer's 详情 tab, board/tasks-panel.tsx): the active sections (待你回答, 进行中) with counts, then the 接下来 and 已完成 folds, closed by default; an empty part says so in one quiet line. No add field: a task starts from the Coordinator conversation, and the desktop New Task item focuses its composer.
- Schedules live on the drawer's 高级 tab (高级 → 定时; the old ?tab=scheduled link opens it once); the scheduled row menu offers 打开任务, 立即运行, 暂停定时, 编辑, 删除…, plus 新建定时.

## Task (Worker) view

- An opened task replaces the Tasks list in the right pane (`?pane=tasks&task=<id>`): `board/task-stream-view.tsx` shows back, title, status chip and the run-trace link, then the Worker stream (`oar/worker-stream-panel.tsx`, `displayMode="worker"`) and its composer, which steers the live run (`POST /api/oar/sessions/:id/input`).
- The full-page Worker view is `/oar/sessions/:sessionId` (`oar/worker-stream-page.tsx`).
