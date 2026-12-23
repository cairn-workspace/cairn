---
title: "06. 模型、账号、限额与路由调度"
description: "以 subscriptionModels 为唯一真源、单一准入门禁叠加多账号自动切换与限流静默挂起的路由体系。"
---

Cairn 不转售任何模型用量。使用者把已有的订阅（ChatGPT / Codex、Claude Code 等）或 API Key 接入多台执行机，服务端结合执行机实时上报的能力清单与单一准入门禁进行路由调度。

## 路由与准入流水线

```mermaid
flowchart LR
  RunnerCap["执行机能力与账号上报"] --> Merge["mergeReportedCapabilities"]
  SubSSOT["团队 subscriptionModels"] --> Sources["listVendorModelSources"]
  Merge --> Sources
  Sources --> Gate["runnerAccountEligibility / isRunnerEligibleForDispatch"]
  Gate --> Dispatch["tryWorkerDispatchRunner"]
  Gate --> Catalog["getModelSources / getModelRouting / listLiveModelCatalog"]
  Dispatch -->|"可用"| Run["启动 Worker 会话"]
  Dispatch -->|"受限 / 用尽"| Switch["automatic-account-switch.ts"]
  Switch -->|"无备选账号"| Park["quota-wait.ts (保持 building 等待恢复)"]
```

## 单一真源契约

| 关注点 | 权威模块 | 不变量 |
|---|---|---|
| 可用订阅模型列表 | `apps/server/src/services/providers/subscription-models.ts`、`provider-model-sources.ts` | 团队 `subscriptionModels` 是执行机发现模型的唯一真源 |
| 账号准入门禁 | `apps/server/src/services/machines/runner-account-eligibility.ts`、`apps/server/src/services/tasks/dispatch-eligibility.ts` | 派发、`getModelSources`、`getModelRouting` 与 `listLiveModelCatalog` 共用同一判定函数 |
| 多账号自动切换 | `apps/server/src/services/providers/automatic-account-switch.ts`、`automatic-account-switch-eligibility.ts`、`automatic-account-switch-records.ts`、`account-switch-effects.ts` | 当某账号受限时，在同一执行机上自动切换至其他可用账号 |
| 限流分类与挂起 | `apps/server/src/services/providers/quota-classifier.ts`、`quota-wait.ts`、`apps/server/src/services/oar/worker-dispatch-presence-and-quota.ts` | 等待恢复的会话保持 `building` 而非直接失败；实时心跳自动治愈过期受限标记 |
| 路由规则与回退 | `apps/server/src/services/providers/routing-rules.ts`、`routing-defaults.ts`、`model-routing.ts`、`model-fallback.ts`、`model-pick.ts` | 取代已下线的旧版 Agent 路由，按项目与角色绑定机器与模型 |
| 用量统计 | `apps/server/src/services/providers/token-usage-cost.ts`、`usage-daily.ts`、`outside-usage.ts` | 记录 Token 消耗与账号归属，支撑每日用量视图与外部 CLI 统计 |

## 多账号优先级规则

1. 执行机实时上报的账号能力（经 `mergeReportedCapabilities` 保留）优先于兜底的按机状态表 `provider_credential_state`。
2. 实时在线心跳与探活自动清除过期的受限状态，无需人工改库。
3. Coordinator 的 `dispatch_task` 与 `oarWorkerDispatchOf` 共用 `quotaWaitDispatchPorts`，确保两条入口的调度与等待语义完全一致。

## 服务端本机账号

当服务端主机同时承担执行机或执行 OAuth / 设备码登录时，相关逻辑收口在 `apps/server/src/services/machines/server-host-accounts.ts` 及同目录拆分模块（`server-host-accounts-auth.ts`、`server-host-accounts-login.ts`、`server-host-accounts-providers.ts`、`server-host-accounts-store.ts`、`server-host-accounts-types.ts`）。

## 相关决策

- [02. Coordinator、任务与助手编排](/zh-cn/docs/architecture/02-coordinator-and-tasks/)
- [04. 执行机 Daemon 与工作区隔离](/zh-cn/docs/architecture/04-daemon-runners-and-workspaces/)
- [ADR-0005: 以 @cairn/shared 作为单一真源](/zh-cn/docs/adr/0005-shared-single-source-of-truth/)
