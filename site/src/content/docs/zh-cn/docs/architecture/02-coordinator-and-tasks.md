---
title: "02. Coordinator、任务与助手编排"
description: "常驻 Coordinator 调度 Worker 与 depth-1 助手的完整时序、Todo.phase 状态机及唤醒合并/重试机制。"
---

Cairn 围绕一个常驻 Coordinator（`chief`）组织工作：它面向单一主人理解意图、拆解任务、派发执行并汇总结果。每条可执行任务对应一个 `todo`、一个活跃 Worker 会话（`conversationId`）、一条独立分支与一个 git worktree。

## 编排时序图

```mermaid
sequenceDiagram
  participant O as 主人
  participant C as Coordinator
  participant D as 调度器
  participant R as Runner
  participant H as 助手 (depth 1)

  O->>C: 提出需求或修复
  C->>D: dispatch_task (项目 / 提示词 / 机器偏好)
  D->>R: 经 machine-wake-hub 下发启动指令
  R->>R: 准备 Worktree 并执行 Harness 回合
  R->>H: 可选 spawn_helper (shared 或 isolated)
  H-->>R: 在父级 runEpoch 内返回结果
  R-->>D: 回传流式事件、交付物与 GitReceipt
  D->>C: 合并唤醒事件 (oar-worker-wake-coalesce)
  C-->>O: 输出精简汇报或 ask_user 拍板卡
```

## 任务状态机（`Todo.phase`）

阶段枚举与语义子集统一收口在 `packages/shared/src/phase.ts`，看板分栏、完成判断与工作区回收共用同一组 helper，杜绝散落重复数组。

```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> queued
  queued --> planning
  planning --> confirm
  confirm --> building
  queued --> building
  building --> needs_input
  needs_input --> building
  needs_input --> waiting_merge
  building --> waiting_merge
  waiting_merge --> done
  building --> done
  building --> failed
  failed --> queued
  building --> stopped
  todo --> closed
  failed --> closed
  stopped --> closed
  done --> [*]
  closed --> [*]
```

| 共享 helper（`packages/shared/src/phase.ts`） | 包含阶段 | 主要用途 |
|---|---|---|
| `ENDED_PHASES` / `isEndedPhase` | `done`, `stopped`, `closed` | 工作区回收（`apps/server/src/services/machines/machine-workspaces.ts`）与终态判定 |
| `TERMINAL_TODO_PHASES` / `isTerminalTodoPhase` | `done`, `stopped`, `closed`, `failed` | 合并队列收尾、停止清理与构建生命周期 |
| `NON_RUNNING_COMPACTION_PHASES` | `todo`, `done`, `stopped`, `closed`, `failed` | 上下文压缩门控（`apps/server/src/services/conversations/compaction-state.ts`） |
| `ACTIVE_LINKABLE_PHASES` | `todo`, `queued`, `planning`, `building`, `confirm`, `needs_input` | 新消息与追问关联到未完结任务 |
| `isSettledTodoPhase` | `done`, `stopped`, `closed`, `failed`, `waiting_merge` | Worker 唤醒同步（`apps/server/src/services/oar/worker-todo-sync-lifecycle.ts`） |

## 核心编排模块

| 子域 | 服务端模块 | 不变量 |
|---|---|---|
| Coordinator 回合与 MCP | `apps/server/src/services/coordinator/coordinator-turns.ts`、`oar-coordinator-mcp.ts`、`oar-coordinator-mcp-dispatch.ts` | 所有控制面操作走强类型 MCP Schema，不绕过确认卡 |
| Worker 派发与同步 | `apps/server/src/services/oar/oar-worker-dispatch.ts`、`oar-worker-todo-sync.ts`、`worker-todo-sync-lifecycle.ts` | 每个任务只允许一个活跃 Worker 会话（`latestBuildId`）；每拍清理旧会话（`superseded-session.ts`） |
| 唤醒合并 | `apps/server/src/services/oar/oar-worker-wake-coalesce.ts`、`apps/server/src/services/coordinator/wakes.ts` | 高频 Worker 状态变化合并为单次唤醒，避免抖动打断主对话 |
| 提问与交回 | `apps/server/src/services/coordinator/coordinator-questions.ts`、`apps/server/src/services/oar/worker-hand-back.ts` | 阻塞升级为结构化卡片；答复统一经 `answerChiefQuestion` 回流 |
| 重试与挂起 | `apps/server/src/services/tasks/retry-policy.ts`、`retry-parking.ts`、`stranded-todo-repair.ts` | 同一原因在未干活前失败受 `RETRY_STREAK_LIMIT` 限制（确定性失败只试一次） |
| 助手子 Agent | `apps/server/src/services/oar/hierarchical-workers.ts` | 严格 depth-1，继承父级 `runEpoch`，受 `DEFAULT_MAX_RUNNING_HELPERS` 限流与 FIFO 排队 |

## 故障与恢复保障

- **旧会话淘汰**：重开与续跑前校验 `isSupersededWorkerSession`，防止过期 Worker 覆盖最新状态。
- **Runner 掉线**：活跃会话原地挂起为 `parked_offline`，机器重连后由 `reconcileOarWorkerPresence` 恢复且不递增 `runEpoch`。
- **搁浅任务自愈**：`repairStrandedWorkerTodos` 周期性修复丢失的状态同步事件。
- **删除/归档彻底清理**：经由 `apps/server/src/services/tasks/build-stop.ts` 同步停止运行中会话、追问、限额等待与合并队列项。

## 相关决策

- [03. 合并队列与交付闭环](/zh-cn/docs/architecture/03-merge-queue-and-delivery/)
- [05. OAR 运行时与 Harness 边界](/zh-cn/docs/architecture/05-oar-runtime-and-harnesses/)
- [ADR-0007: 绑定 Commit 的合并确认卡取代盲目自动合并](/zh-cn/docs/adr/0007-confirmed-merge-card-over-auto-ship/)
