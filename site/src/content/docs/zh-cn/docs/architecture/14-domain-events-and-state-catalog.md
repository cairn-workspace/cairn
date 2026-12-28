---
title: "14. 领域事件与状态跃迁目录"
description: "统一梳理 Todo.phase、OarSessionStatus 语义分组、TaskShipState、持久化记录类型与 SSE 实时事件全集。"
---

本篇完整记录 Cairn 的核心状态机、语义分组、持久化日志类型与实时 SSE 事件，确保各端直接复用 `packages/shared` 真源而非各自手写状态列表。

## 核心状态机对齐图

```mermaid
flowchart TD
  T1["Todo.phase: todo -> queued -> planning"] --> T2["confirm -> building"]
  T2 --> T3["needs_input / waiting_merge"]
  T3 --> T4["done / failed / stopped / closed"]

  S1["OarSessionStatus: opening -> active"] --> S2["waiting_approval / waiting_question / needs_attention"]
  S2 --> S3["rate_limited / parked_offline / warm_idle"]
  S3 --> S4["completed / failed / interrupted / disposed"]

  M1["TaskShipState: queued -> shipping"] --> M2["shipped"]
  M1 --> M3["failed (可重试)"]
```

## `Todo.phase` 契约表（`packages/shared/src/phase.ts`）

| 阶段 | 看板分组 | 左侧控件 | 允许操作 | 主操作 |
|---|---|---|---|---|
| `todo` | `up_next` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `queued` | `working` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `planning` | `working` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `confirm` | `needs_input` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `building` | `working` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `needs_input` | `needs_input` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `waiting_merge` | `needs_input` | `checkbox` | `complete`, `archive`, `open` | `open` |
| `done` | `resolved` | `status-icon` | `archive`, `open` | `open` |
| `failed` | `failed` | `status-icon` | `retry`, `archive`, `open` | `open` |
| `stopped` | `resolved` | `status-icon` | `retry`, `archive`, `open` | `open` |
| `closed` | `resolved` | `status-icon` | `archive`, `open` | `open` |

所有调用方必须从 `packages/shared/src/phase.ts` 导入 `isEndedPhase` 和 `TODO_PHASE_CONTRACT`，禁止散落硬编码阶段数组。

## `OarSessionStatus` 语义分组矩阵（`packages/shared/src/records/stream.ts`）

Cairn 将 13 个规范会话状态（`OAR_SESSION_STATUS_VALUES`）划分为以下语义分组：

| 状态 | `ENDED` | `NON_ENDED` | `ACTIVE_WORKER_SLOT` | `INPUT_ACCEPTING` | `TURN_RUNNING` | `LIVE_OR_WARM` | `WAITING_FOR_RUNNER` | `WAITING_HOLD` | `STOPPED_PARENT` |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| `opening` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — |
| `active` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — |
| `stopping` | — | ✓ | ✓ | — | — | — | ✓ | — | ✓ |
| `warm_idle` | — | ✓ | — | — | — | ✓ | — | — | — |
| `waiting_approval` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `waiting_question` | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `needs_attention` | — | ✓ | ✓ | ✓ | — | ✓ | ✓ | — | — |
| `rate_limited` | — | ✓ | — | — | — | — | ✓ | ✓ | — |
| `parked_offline` | — | ✓ | — | — | — | — | ✓ | — | — |
| `completed` | ✓ | — | — | — | — | — | — | — | — |
| `failed` | ✓ | — | — | — | — | — | — | — | ✓ |
| `interrupted` | ✓ | — | — | — | — | — | — | — | ✓ |
| `disposed` | ✓ | — | — | — | — | — | — | — | ✓ |

在首条转录记录到达前，Runner 通过 `OAR_PREPARING_STEPS` 上报准备进度：`fetching` → `worktree` → `dependencies` → `starting-agent`。

## 辅助生命周期枚举

| 枚举 | 真源路径 | 取值 |
|---|---|---|
| `TaskShipState` | `packages/shared/src/records/stream.ts` | `queued`, `shipping`, `shipped`, `failed` |
| `AccountLoginState` | `packages/shared/src/protocol/sse.ts` | `starting`, `open-url`, `enter-code`, `scan`, `completed`, `failed`, `cancelled` |
| `HelperReportOutcome` | `packages/shared/src/records/stream.ts` | `completed`, `failed`, `aborted`, `rate_limited` |
| `HelperReportDeliveryState` | `packages/shared/src/records/stream.ts` | `pending`, `delivered`, `undelivered_parent_stopped` |
| `OarSessionKind` | `packages/shared/src/records/stream.ts` | `coordinator`, `worker`, `helper` |
| `StreamRecordKind` | `packages/shared/src/records/stream.ts` | `lifecycle`, `user`, `assistant`, `thinking`, `tool`, `question`, `approval`, `usage`, `error`, `checkpoint`, `raw` |

## 实时事件目录（`packages/shared/src/protocol/sse.ts`）

### 团队流（`TeamStreamEvent`，`/api/teams/{id}/stream`）

| 事件 `type` | 产生方 | 客户端动作 / 缓存失效 |
|---|---|---|
| `hello` | 流建立 | 保存 `connectionId` 与 `followRevision` 用于后续订阅 PUT |
| `ping` | 心跳定时器（`10 s`） | 重置连接保活看门狗 |
| `machine_presence` | 执行机 WS 在线追踪 | 更新对应 `machineId` 在线/离线状态 |
| `machine_enrollments` | 注册路由 | 失效待审批执行机列表 |
| `todo` | 任务编排 | 按版本 `v` 更新缓存中的任务文档 |
| `build` | 构建 / 交付管线 | 按版本 `v` 更新构建状态与项目视图 |
| `notification` | 通知 / IM 路由 | 按 `targetClientId` 过滤并展示通知 |
| `computer.state` | 设备在线服务 | 刷新浏览器 / CUA 实时状态 |
| `chief.updated` | Coordinator 状态变更 | 刷新主助手配置与模式 |
| `account_login` | Runner 登录中继 | 推进二维码 / 设备码 / OAuth 登录弹窗 |
| `account_switch` | 账号切换协调器 | 更新账号切换横幅与受影响的 `sessionIds` |
| `account_sync` | 账号同步服务 | 刷新跨执行机同步状态表 |
| `conversation` | 流分发扇出 | 投递嵌套的 `ConversationStreamEvent` 或 `preview_reset` |

### 会话信封事件（`ConversationStreamEvent`）

| 事件 `type` | 载荷摘要 | 客户端动作 |
|---|---|---|
| `ping` | `seq` | 会话级保活 |
| `message` | `transcriptRow`、可选 `deliveredQueue`、`clientMessageId`、`runSettled` | 追加/去重消息并清除乐观发送态 |
| `text_delta` | `text` | 增量拼接助手文本流 |
| `thinking_delta` | `text` | 增量拼接思考流 |
| `step` | `stepJournalRow` | 更新步骤状态徽章与耗时 |
| `activity` | `stepActivity` | 更新实时工具活动指示器 |
| `agent_todo` | `agentTodo` | 刷新内部 Agent 清单 |

## 相关文档

- [02. Coordinator、任务与助手编排](/zh-cn/docs/architecture/02-coordinator-and-tasks/)
- [12. 协议契约、线协议 Schema 与性能预算](/zh-cn/docs/architecture/12-protocol-contracts-and-schemas/)
- [13. 故障模式与恢复矩阵（FMEA）](/zh-cn/docs/architecture/13-failure-modes-and-fmea/)
- [17. 会话连续性、上下文生命周期与交接](/zh-cn/docs/architecture/17-session-continuity-and-context-lifecycle/)
