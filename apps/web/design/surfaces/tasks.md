# Tasks panel and task thread

The right-hand Tasks panel (the `任务` button) and the Worker view it opens. Reference shots: t3code and Amp and the Claude Duet frames in Claude.ai and Claude Duet.

## Rules

Scope: `apps/web/src/board/tasks-`, `apps/web/src/board/task-`, `apps/web/src/board/thread-`, `apps/web/src/board/use-thread-`, `apps/web/src/board/use-tasks-view`, `apps/web/src/board/use-mark-done`, `apps/web/src/board/use-mark-thread-read`, `apps/web/src/board/work-panel`, `apps/web/src/components/thread/`, `apps/web/src/detail/`, `apps/web/src/schedules/`, `apps/web/e2e/detail-`, `apps/web/e2e/schedules-`, `apps/web/test/tasks-`, `apps/web/test/task-`, `apps/web/test/thread-`, `apps/web/test/can-mark-done`

| Id | Rule | Check |
|---|---|---|
| C10 | A row that stands for work shows state and age, grouped by what needs the user; per-surface details live in the surface files. | H |

## Tasks panel

- TaskRow (thread/task-row.tsx): single quiet line grouped by owner attention; shows status glyph, title, "word · what -> where · age" in ink-2, and a single tree-elbow line beneath for PRs (#n - state / N 个已合并, tokens --pr-open, --pr-pending, --pr-failed, --pr-merged). Selecting rows reveals bottom bulk bar 已选 N 个 · 完成 · ×.
- Tabs & schedules: plain ink labels 进行中, 接下来, 定时, 已完成 without counts (/app?pane=tasks&tab=scheduled); scheduled row menu offers 打开任务, 立即运行, 暂停定时, 编辑, 删除…, plus 新建定时.
- Inline add (board/tasks-add-input.tsx): + toggles inline --radius-tile composer (添加任务…, 添加并开始 / 添加到待开始 / 先放待开始, tasks-add-defer), posting to POST /api/projects/:id/todos.

## Task (Worker) view

- An opened task replaces the Tasks list in the right pane (`?pane=tasks&task=<id>`): `board/task-stream-view.tsx` shows back, title, status chip and the run-trace link, then the Worker stream (`oar/worker-stream-panel.tsx`, `displayMode="worker"`) and its composer, which steers the live run (`POST /api/oar/sessions/:id/input`).
- The full-page Worker view is `/oar/sessions/:sessionId` (`oar/worker-stream-page.tsx`).
