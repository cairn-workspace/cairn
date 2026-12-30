---
title: "06. 模型、账号、限额与路由调度"
description: "以 subscriptionModels 为唯一真源、单一准入门禁叠加多账号自动切换、限额耗尽零 Token 用量回顾与执行机选路的路由体系。"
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

## 模型、执行机与账号四级选路漏斗

每次 Coordinator 回复或 Worker 任务派发，都会按顺序经过四个阶段，把路由规则、机器健康、热项目缓存与多账号池彼此解耦。

```mermaid
flowchart TD
  Start["对话轮次或任务派发请求"] --> Stage1["1. 模型与运行时解析 (routing-rules / model-routing / model-pick)"]
  Stage1 --> Stage2["2. 执行机准入门禁 (isRunnerEligibleForDispatch)"]
  Stage2 -->|"指定机器或已绑工作区"| Stage4["4. 在目标执行机上选择账号"]
  Stage2 -->|"自动选机"| Stage3["3. 执行机排序 (热缓存亲和 + 最少负载 + defaultMachineId)"]
  Stage3 --> Stage4
  Stage4 -->|"当前或备选账号可用"| Execute["启动或继续会话"]
  Stage4 -->|"该机账号全部受阻"| Wait["经 quota-wait.ts 保持 building 等待恢复"]
```

1. **第 1 阶段——模型与运行时解析**（`apps/server/src/services/providers/routing-rules.ts`、`apps/server/src/services/providers/model-routing.ts`、`apps/server/src/services/providers/model-pick.ts`）：按显式指定、项目/角色路由规则、团队默认值、厂商与运行时映射的优先级确定目标模型。
2. **第 2 阶段——执行机准入门禁**（`apps/server/src/services/oar/worker-dispatch-runner-selection.ts` 中的 `isRunnerEligibleForDispatch`）：仅保留在线且 WebSocket 已连接、协议版本在支持窗口内、磁盘与内存健康、已安装并授权目标运行时/模型、满足所需能力，且通过 `runnerDispatchAccountEligibility`（当前账号可用，或已开启自动切号且存在至少一个未暂停的可用备选账号）的执行机。
3. **第 3 阶段——执行机排序与平局裁决**（`apps/server/src/services/oar/worker-dispatch-runner-selection.ts` 中的 `pickLeastBusyRunner`）：
   - 请求显式指定了机器（或会话已绑定工作区所在执行机）时，严格留在原机，不做静默跨机漂移。
   - 否则按实时活跃 Worker 数量排序。
   - **热项目亲和（Warm Project Affinity）**：`capabilities.cachedProjectIds` 包含当前 `projectId` 的执行机会优先承接，直到满足 `warmLoad < WARM_RUNNER_SPILL_LOAD`（`4`）且 `warmLoad - overallLoad < WARM_AFFINITY_SPILL_DELTA`（`2`）不再成立时，才溢出到全局最空闲的可用执行机。
   - 负载相同时优先选择 `defaultMachineId`。
4. **第 4 阶段——执行机内账号选择**（`apps/server/src/services/machines/runner-account-eligibility.ts`、`apps/server/src/services/coordinator/coordinator-account.ts`）：
   - 若 `activeAccountId` 对当前模型的额度分组可用（`isRunnerVendorAccountUsable`），优先继续使用。
   - 确认额度耗尽且开启自动切号时，`resolveNextRunnerVendorAccount` 按配置顺序环形推进（`(fromIdx + 1) % list.length`），跳过已暂停或受阻的账号。
   - `apps/server/src/services/providers/automatic-account-switch.ts` 持久化切换并迁移在途会话；若该机所有同厂商账号均受阻，则由 `apps/server/src/services/providers/quota-wait.ts` 将任务挂起为 `building`，等待最早重置时间点恢复。

## 额度耗尽自动用量回顾架构

当订阅到达窗口耗尽——无论是自动切换到备用账号（`account_switched`），还是全部账号受阻进入挂起等待（`quota_exhausted`）——Cairn 都会在对话流中自动附带一份**零额外 Token 的纯 SQL 用量回顾**。

```mermaid
flowchart LR
  UsageDB["worker_usage_minute + chief_turn_usage (accountId)"] --> Agg["buildAccountQuotaRecap (五小时 SQL 聚合)"]
  Agg --> Switch["account-switch-effects.ts (account_switched.recap)"]
  Agg --> Park["quota-wait.ts + oar-control-plane-hooks.ts (quota_exhausted)"]
  Agg --> Notify["notifications.ts (通知附带 Top-2 消耗摘要)"]
  Switch --> Shared["runner-accounts.ts 共享 Schema"]
  Park --> Shared
  Shared --> NativeUI["QuotaRecapDivider.tsx (EventDivider + Collapsible)"]
```

### 为什么采用耗尽后纯 SQL 聚合，而不是提前让模型自述

- **零额外 Token 开销**：窗口已经耗尽时，不会再浪费宝贵的对话轮次让即将触顶的模型自己写总结。
- **零误报**：在上限以下自然结束的会话不会提前弹出打扰性的预警卡片。
- **跨任务全局准确**：单轮模型调用看不到共享同一订阅的其他并发 Worker 任务，只有服务端 SQLite 持有完整的 `(teamId, vendor, accountId)` 归属账本（`#6341`）。
- **单一契约覆盖两种结果**：自动切号和全号挂起复用同一套 `quotaUsageRecapSchema` 与聚合逻辑。

### 投递、防重与原生 UI 稳定性不变量

- **归属与聚合**：`token_usage` 存的是每个会话的累计总量，因此 Worker 用量另按分钟和 `accountId` 记入 `worker_usage_minute`（保留 24 小时，`apps/server/src/services/providers/worker-usage-minutes.ts`），Coordinator 用量取自 `chief_turn_usage`；`apps/server/src/services/providers/quota-usage-recap.ts`（`buildAccountQuotaRecap`、`formatQuotaRecapNotificationSnippet`）按 `(teamId, vendor, accountId)` 聚合滚动五小时窗口内的总 Token、消耗它们的任务和对话数、账号重置信息与 Top-3 消耗方（任务或 Coordinator）及占比。
- **共享契约**：`packages/shared/src/records/runner-accounts.ts` 定义 `quotaUsageRecapSchema`、`accountSwitchedContentSchema.recap` 与 `quotaExhaustedContentSchema`。
- **防重与通知**：自动切号由 `apps/server/src/services/providers/account-switch-effects.ts` 附带 `recap`；任务挂起由 `apps/server/src/services/providers/quota-wait.ts` 与 `apps/server/src/services/oar/oar-control-plane-hooks.ts` 在首次挂起时写入 `quota_exhausted` 记录，同一机器同一厂商 5 分钟内最多一条。该机还有其他账号有额度时（未开自动切号、账号被暂停或会话无法迁移），用 `exhaustedAccountLabel` 只写明用完的那个账号；否则表示全部用完，开启自动切号时 `earliestResetAt` 取所有账号里最早的重置时间。并由 `apps/server/src/integrations/notifications/notifications.ts` 在通知摘要中追加前两名消耗方。
- **原生客户端零跳动约束**（`apps/nsh/src/components/QuotaRecapDivider.tsx`）：
  - 在 `EventDivider` 中使用**固定宽度触发按钮**（固定文案配合 `FoldChevron` 旋转），点击展开/收起不会造成居中分隔线的水平位移。
  - 使用原生 `Collapsible`（`reveal`）叠加遵循 `reduceMotion()` 的透明度动画，并将顶部间距放进折叠内容内部，收起时保持零额外纵向空隙。
  - 账号标题/复制按钮与额度/消耗元数据拆成两行并在窄窗下自动换行；耗尽账号改为独立圆角小卡，避免多行换行时出现多余左边框；可点击任务行显示 `chevron-right` 并与不可点击的 Coordinator 行保持百分比列严格对齐。


  - **总管与 Worker 单一真源压缩模型与角色阈值公开接口**（`packages/shared/src/compaction-policy.ts`、`services/conversations/shadow-compaction.ts`、`services/conversations/role-compaction.ts`、`services/conversations/compaction-window.ts`、`services/oar/worker-compaction.ts`、`services/oar/oar-session-handoff.ts`，TLA 模型 `docs/tla/runtime/AccountSwitchHandoffCompaction.tla`）：总管和 Worker 共用同一套压缩与交接模型，仅通过公开函数 `compactionThresholdsForRole(role, contextWindow, { modelId, overrides })` 按角色读取阈值。总管保持原有公式（`backgroundAt` 取 `compactAtForModel(kind: 'coordinator')`，`shadowAt = min(backgroundAt, floor(0.68 × W))`）；Worker 影子预交接阈值 `shadowAt = floor(0.70 × W)`（500K 窗口即 350K），`backgroundAt` 为 80% 窗口，角色比值可通过 `overrides` 公开设定。`idle_pre_ttl` 闲时压缩对**两个角色默认同时开启**，TTL 统一经共享 `modelCacheTtlMs` 计算（Worker 通过 `estimateLastTurnCacheUsage` 按与总管相同的相邻 usage 差值取单轮缓存读/写），并由同一个 `armRoleIdlePreTtlCompaction` 与 `evaluatePreTtlIdleCompaction` 定时调度（默认 `ttlMs >= 1h`、`contextTokens >= 60K`、温热 `cacheRead > 0`、提前 6 分钟）。两侧共用同一个 `ShadowCompactionSlot` 状态机：摘要统一在服务端压缩摘要模型通道（`ctx.oarHandoffSummarize ?? coordinatorHandoffSummarizer`）上生成，绝不在已耗尽旧 Worker 账号上跑总结；增量轮次在提交压缩应用时通过 `collectIncrementalTurnsSince` 与 `appendIncrementalTurnsToBrief` 终采追加（准备完成到应用之间新完成的轮次也不会丢）；Brief 统一由 `composeRoleHandoffBrief` 输出（保留 `Original task request:` 目标段与 20,000 字符上限，失败回退单一 `deterministicHandoffBrief`）。原 `handoff-compaction-policy.ts` 三档（`direct` / `resume_then_idle_compact` / `summary`）已删除，`assembleHandoffBrief` 对所有 runtime 统一走同一摘要通道，不再按 `<50%` 跳过摘要；`automatic-account-switch.ts` 对非 Antigravity 也注入同一 `summarize`。`collectHandoffFacts` 不再按 40 条/4,000 字头部截断，改为最新优先按预算选入再按时间顺序输出（兜底 `stepLines` 8K、摘要输入 `summaryTail` 24K 且单行上限 1,200 字），保留近期口头约束。Worker 影子与 `idle_pre_ttl` 压缩（`WorkerCompactionEngine`，由 `machine-session-status.ts` 上报状态触发且不反向 import `context.ts`）后台准备摘要，仅在会话行仍为 `warm_idle` 且 `runEpoch` 等于 `baseRunEpoch`、无 `pendingShip`/切号进行中、未被取代时经 `applyWorkerShadowHandoff` 原子 CAS 递增 `runEpoch`、清空 `runtimeSessionId` 开启压缩后的新会话（当前号仍可用则沿用当前号，否则 `workerAccountOnRunner` 选健康兄弟号），排队用户 follow-up 经 `resolveFollowupEpochRestartInTransaction` 原样保留，并写入 `metadata.compaction` 与 10 分钟防循环冷却。原生 `resume` 机制本身保留：真实 `direct-resumed` 收到统一的 `SYSTEM_QUOTA_CONTINUE_PROMPT` 短指令，跨账号或冷开仍收完整 Brief。手动 `handoffOarSession` 仍仅在 `rate_limited` 状态可发起，并沿用当前健康号或健康兄弟号。

## 单一真源契约

| 关注点 | 权威模块 | 不变量 |
|---|---|---|
| 可用订阅模型列表 | `apps/server/src/services/providers/subscription-models.ts`、`provider-model-sources.ts` | 团队 `subscriptionModels` 是执行机发现模型的唯一真源 |
| 账号准入门禁 | `apps/server/src/services/machines/runner-account-eligibility.ts`、`apps/server/src/services/tasks/dispatch-eligibility.ts` | 派发、`getModelSources`、`getModelRouting` 与 `listLiveModelCatalog` 共用同一判定函数 |
| 多账号自动切换 | `apps/server/src/services/providers/automatic-account-switch.ts`、`automatic-account-switch-eligibility.ts`、`automatic-account-switch-records.ts`、`account-switch-effects.ts` | 当某账号受限时，在同一执行机上自动切换至其他可用账号 |
| 限流分类与挂起 | `apps/server/src/services/providers/quota-classifier.ts`、`quota-wait.ts`、`apps/server/src/services/oar/worker-dispatch-presence-and-quota.ts` | 等待恢复的会话保持 `building` 而非直接失败；实时心跳自动治愈过期受限标记 |
| 耗尽自动用量回顾 | `apps/server/src/services/providers/quota-usage-recap.ts`、`packages/shared/src/records/runner-accounts.ts`、`apps/nsh/src/components/QuotaRecapDivider.tsx` | 基于 `accountId` 的五小时窗口纯 SQL 聚合，零额外模型 Token，原生展开零位移 |
| 路由规则与回退 | `apps/server/src/services/providers/routing-rules.ts`、`routing-defaults.ts`、`model-routing.ts`、`model-fallback.ts`、`model-pick.ts` | 取代已下线的旧版 Agent 路由，按项目与角色绑定机器与模型 |
| 用量统计 | `apps/server/src/services/providers/token-usage-cost.ts`、`usage-daily.ts`、`outside-usage.ts` | 记录 Token 消耗与账号归属，支撑每日用量视图与外部 CLI 统计 |

## 多账号优先级与额度刷新规则

1. 执行机实时上报的账号能力（经 `mergeReportedCapabilities` 保留）优先于兜底的按机状态表 `provider_credential_state`。
2. 实时在线心跳与探活自动清除过期的受限状态及 `(vendor, normalizedIdentity, quotaGroup)` 全局冷却，无需人工改库。
3. **刷新模式边界**：Claude 与 Codex 使用流式被动观测 + TTL/退避刷新；Antigravity 保持 `vendorQuotaRefreshMode('antigravity') === 'manual'`（`PassiveQuotaRefresh.tla`），**绝不设 `setInterval` 轮询、绝不靠 TTL 后台自动拉起 `agy`**。窄 `/usage` 读取只走明确事件触发并由 `EventQuotaRefresher` 把关（`AntigravityEventQuotaRefresh.tla`）。
4. **Antigravity 事件驱动额度刷新（`EventQuotaRefresher`）**：
   - **为何不在派单前/正常任务结束时/中途定时探**：这些做法会把自动任务吞吐量变成对 Google 额度接口的高频机械请求。Antigravity 只在以下受控事件读取 `/usage`：
     - **T1 打开面板**：打开 Settings 模型页、侧栏执行机弹窗点进具体设备（`place-popover-accounts`，通过 `machineIds` 定向该机）、打开 macOS 菜单栏托盘弹窗。客户端 30 秒内合并面板打开类请求至多一次 `POST /api/teams/:id/accounts/quota/ensure-fresh`；顶部 Refresh All 与设备页刷新按钮额外携带 `manual_refresh`。接口请求体为 `{ trigger?, machineIds?, accountIds? }`（`machineIds` 至多 32 个、`accountIds` 至多 64 个）；显式传空 `machineIds` 或空 `accountIds` 返回 `dispatched: 0` 且不广播任何帧，省略 `accountIds` 交给 runner 冷却闸自行筛选，显式传 `accountIds` 则去重后原样写入 wire 帧。
     - **T2 切回前台**：额度面板可见且主窗口重新获得焦点时，仅当距上次 ensure 请求已满 10 分钟才发送 `workbench_visible`。
     - **T3 额度耗尽**：turn 错误帧命中额度失败（`isAntigravityTurnQuotaFailure`）、流式观测到 `rateLimited` 或对应模型桶 `usedPercent >= 100` 时，延迟 30 秒稳定期后只补刷这一个账号（单账号最小间隔 60 秒），同机健康兄弟账号不被唤醒。
     - **首次派单挂起前窄探（Pre-park）**：新任务首次选路返回 `rate_limited`（尚未开跑）时，服务端异步挑选作用域内 `resetsAt` 最早或已过期的 1 个首选候选账号，发一条只含该 `accountIds` 的窄 ensure 帧（同 `(teamId, model)` 60 秒内至多一次）。有健康账号可正常派单时不触发；周期恢复扫描直调 `tryWorkerDispatchRunner`，不经过此入口。最早重置时间相同时优先 `activeAccountId`，wire 帧同时收窄 `machineIds` 与该单个 `accountIds`；由于 runner 端只有 `exhausted`（T3）走独立 60s 分支，非 `exhausted` 的 ensure 触发仍受 runner 自身 10 分钟冷却、探测 429 退避与并发上限约束。
     - **服务端窄上下文边界**：服务端扇出与 pre-park 辅助函数位于 `machine-account-quota-ensure-fresh.ts`，参数只接收本地声明的 `QuotaEnsureContext`（`db: Db` 加最小的 `machineHub.isConnected` / `sendToMachine` 方法，帧类型用 `MachineStreamEvent`），**禁止 import `context.ts`，连 `import type` 也不行**——因为 `worker-dispatch-core.ts` 在运行时引用了 pre-park 探测函数，而 `context.ts` 又会经各服务间接依赖回 `worker-dispatch-core.ts`（dependency-cruiser 会把纯类型边计入环检测，之前一个 `AppContext` 类型引用就闭合出 204 条环报告）。由 `apps/server/test/quota-ensure-context-boundary.test.ts` 与 `import-cycle-gate` 共同守护。
   - **按账号闸门与有界并发**：只查 `signed-in`/`limited` 账号；正在跑或已排队的去重；非耗尽触发在成功后受单账号 10 分钟 `lastAttemptAt` 冷却（发起前打时间戳），失败或超时改用指数退避 60s→120s→240s→300s 封顶（绝不锁 10–30 分钟），满额窗口 `resetsAt` 过 30 秒稳定期（`hasSettledExhaustedWindowReset`）也可放行。队列上限 16、**单机并发上限 4 个**（`agy` 用账号独立隔离环境）。
   - **两种 429 分开处理**：`/usage` 探测自身 429 只走 `rateLimitTracker` 阶梯退避（5/15/30/60 分钟 + `Retry-After` + 抖动）并保留旧进度条，绝不把账号判成 `limited`；turn 内撞 429 才计入额度受限并触发 T3。
5. **流内被动观测（`observeUsage`）**：流帧携带结构化配额字段或官方额度耗尽提示文本时（`extractObservedAccountQuota` -> `extractAntigravityObservedQuota`），零额外进程直接更新缓存窗口。普通助手输出不携带剩余百分比，因此被动观测负责耗尽/精确 `resetsAt` 恢复而非每轮百分比。`login.ts` 在登录/导入完成时统一调用 `onAccountSignedIn`，对 Antigravity 与 Doubao 都立即调度一次只含该账号 `accountId` 的窄 `manual_refresh` 探测（不阻塞登录返回，配合服务端有界 `quotaPending` 轮询）；对 Doubao 还会清掉此前的失败冷却记录并写入 `signed-in` 探测态，避免新扫码登录被之前缺 cookie 的失败退避卡住。
6. **惰性重置与缓存秒开展示**：`resetsAt <= now` 的窗口在服务端派单（`activeQuotaUsedPercentOrNull`、`limitedStateElapsed`）和前端 `quotaLines` 中均视为已重置（无 `resetsAt` 或 epoch 哨兵窗口保留）。当账号全部缓存窗口都已过期：Settings 与侧栏渲染固定槽位的 loading 骨架占位与标题行内联状态胶囊（槽位高度契约见 `09-clients-realtime-and-local-first.md`），侧栏与菜单栏绝不画过期红条或因过期缓存显示已达上限；菜单栏显示 `同步中` 或未过期周桶（`durationMs === 604_800_000`）最小周剩余（`周 N`），账号卡片下方不再渲染手动单账号刷新小图标行。 CodeBuddy 额度是单一积分池窗口（`id: credits`，`durationMs` 对应套餐周期，不是固定 5h/周窗组合），客户端只渲染 1 行周期额度，绝不补假的「每周 —」占位行。
7. **共享派发入口**：Coordinator 的 `dispatch_task` 与 `oarWorkerDispatchOf` 共用 `quotaWaitDispatchPorts`，确保两条入口的调度与等待语义完全一致。
8. **零子进程发现与发布安全**：执行机能力上报对未变化的二进制使用 `ProviderCatalogCache` 预热，非核心与未登录运行时目录保持 `on_demand`（`catalogPolicy: 'core_when_logged_in'`），统一从 `runtimes` 清单派生 `antigravity`/`codexLogin`/`devin`，只对真正不完整的活动运行时调用 `probeOneRuntime`，绝不调用全局 `startProbe(true)` 或在后台探测失败时覆盖健康缓存（`05-oar-runtime-and-harnesses.md`）。对于 `runtimes[].models` 缺失或为空的非 Claude 运行时（目录延迟到 `on_demand` 探测），`modelSources` 从 `sourceAccount` 选中的同一账号条目读取 `accounts[vendor].accounts[].models`（需为 `signed-in` 或 `limited`）补齐 `source.models`；`runtimes[].models` 非空时以其为准，Claude 规范目录保持不变，`accounts[vendor]` 兜底来源同样使用账号模型。
9. **豆包网页额度会话与扫码登录（`mode: 'web_quota'`）**：豆包 CLI `login --qr=png` 只授权 CLI Agent 本身，不会写出 `readDoubaoAccountUsage` 查询网页订阅接口所需的 cookie 文件 `web-session.json`。网页额度授权因此复用现有 runner 登录通道（HTTP `startAccountLoginBodySchema.mode` 与 WS `machine.account.login.start` 的 `mode: 'web_quota'`、`account_login` 事件的 `qr` PNG base64），由 `runDoubaoWebQuotaLogin`（`apps/daemon/src/runtime/oar/runner-accounts/doubao-web-login.ts`）在 `import`/`replace`/单 OS 用户分支之前处理（TLA 模型 `DoubaoWebQuotaLogin.tla`）：
   - **每账号独立 cookie 文件、读写同一路径**：`RunnerAccountsManager.accountCliEnv('doubao', accountId)` 写入 `DOUBAO_WEB_SESSION_FILE = <home>/accounts/doubao/<accountId>/web-session.json`；`startDoubaoWebQrLogin` 与 `readDoubaoAccountUsage` 都经该 env 解析到同一账号文件，同机多个豆包账号互不覆盖，删除账号时随账号目录一起清理。
   - **原子写落盘后才发 `completed`**：`writeDoubaoWebSession` 先写 `0o600` 临时文件再 `renameSync` 原子替换。`completed` 只在 session 落盘成功后发出；取消、过期、被拒或超时不改动旧的有效 cookie，也不为新建但被中止的流程留下孤儿账号记录。后发起的新登录会取消同厂商未完成的旧登录（`activeLogins` + `AbortSignal` 立即中止轮询）。
   - **上游 Passport QR 协议与 session cookie 校验**：`startDoubaoWebQrLogin` 调 `get_qrcode` / `check_qrconnect` 时带官方参数 `aid=497858`、`next=https://www.doubao.com`、`account_sdk_source=web`、`language=zh` 及浏览器 `User-Agent` 与 `Referer: https://www.doubao.com/`（裸请求会被上游拒绝为 `error_code: 22` 非法应用或 `error_code: 3` 缺少参数）。轮询截止不超过二维码 `expire_time`，容忍至多 9 次连续网络/JSON 抖动，`status: "expired"` / `error_code: 1107` / 过期文案判为 `expired`；只有拿到真实会话 cookie（`sessionid` / `sessionid_ss` / `sid_tt` / `sid_guard`）才写入 `web-session.json`（确认时缺会话 cookie 仅在 `*.doubao.com` 同域内手动跟随 `redirect_url` 收集 cookie，`passport_csrf_token` 绝不冒充会话）。
   - **纯 HTTP 窄探（零模型 turn、无定时轮询）**：`doubao` 与 Antigravity 共用 `EventQuotaRefresher`（同样的单账号 single-flight、成功 10 分钟冷却、失败 60s→300s 退避与并发上限）并发布 `quotaSync`。`probeOne` 对豆包跳过 `installation()` 子进程探测、也不调用 Antigravity 专属的 `resolveFreshPlan`（仅 `vendor === 'antigravity'` 运行），直接调 `accountUsage` 且超时封顶 15s；`reauth_required` 映射为 `quotaSync.lastError: 'auth'`（不把 CLI Agent 的 `state` 改成登出），让前端显示「扫码同步」动作而不是无限骨架屏。`ensure-fresh` 的 `vendor` 契约（HTTP `ensure-fresh` 与 wire `machine.account.ensure_quota_fresh`）：`vendor` 接受 `'antigravity' | 'doubao'` 或缺省。缺省时不带 `vendor`（HTTP 服务端不得硬编码补 `'antigravity'`），经 stream 帧原样透传由 `RunnerAccountsManager.ensureFreshQuota` 扇出到 `antigravity` 和 `doubao`；指定 `vendor: 'doubao'` 时从 HTTP 到 wire schema 到 `stream-handlers.ts` 全链透传到豆包窄探。HTTP 未指定 `machineIds` 时，服务端候选预过滤保留拥有对应 `vendor` 账号的已连接机器（缺省 `vendor` 时 Antigravity 或豆包账号任一即可，不再只保留 Antigravity 机器）；pre-park 探针显式传 `vendor: 'antigravity'` 保持只刷 Antigravity。`parseDoubaoQuotaResponse` 保留人读 `label` 并保守推断 `durationMs`，前端 `quotaPeriod` 据此展示标准周期标签；全局 `normalizeUsageWindows` 命名与指纹逻辑保持不变。

## 竞品对比与 Cairn 最佳实践

按仓库参考顺序（Amp → Paseo → Orca，订阅与账号模型已对齐 Orca），下表对比主流产品在多账号切换、执行机路由、用量回顾和消耗策略上的做法。

| 维度 | Amp (`ampcode.com/manual`) | Paseo (`getpaseo/paseo`) | T3 Code (`pingdotgg/t3code`) | Orca (`stablyai/orca`) | Cairn |
|---|---|---|---|---|---|
| **多账号与切换** | 手动 CLI 切换；Model Routing 在受限时切向已配连接 | Quota Relay 在多个账号与机器间轮换接力，尽量不断开上下文 | `shadowHomePath` 隔离凭据；目前主要等待重置，社区在推回退链提案 | 隔离账号主目录 + 可选按优先级自动切换 | 按执行机维护账号池 + 优先级顺序自动切换（`automatic-account-switch.ts`） |
| **执行机 / 拓扑** | 托管云端 Orb 与自托管 runner；线程绑定所属环境 | 本地 Client-Daemon 管理原生进程与 Worktree | 按线程驱动本地 CLI 实例 | 本地机器/Worktree 配账号选择 | 多机纯出站 Runner + 热项目亲和 + 最少负载排序 |
| **用量可见与回顾** | 按需跑 CLI（`amp usage --details`）或向 Puck 追问 | 提供商与中继状态可见 | Usage → Limits 汇总滚动窗口与周窗口 | 状态栏快切 + 社区轮换脚本 | 耗尽时刻自动插入零 Token 纯 SQL `EventDivider` 回顾卡 + 通知附前两名消耗 |
| **默认消耗策略** | 单一激活账号 / 路由连接 | 接力轮换 | 单线程固定实例；社区提议预留上限 | 按优先级顺序逐个耗尽 | 按优先级顺序逐个耗尽（支持暂停跳过） |

### 对 Cairn 的最佳实践

1. **用量回顾**：借鉴 Amp 的线程级归属视角，结合 Cairn 事件驱动的原生架构——在窗口耗尽瞬间以零 Token 纯 SQL 插入可展开回顾卡；平时保持对话流干净，切号或挂起时一眼看清消耗去向。
2. **账号消耗策略——为什么按「顺序用尽」**：
   - **保住 Prompt Cache 命中率**：把请求分散到多个账号会打碎厂商的缓存局部性，反而让总体 Token 消耗更快。
   - **保留未触碰的备用账号**：先用完当前账号，可以推迟备用账号滚动窗口的起算时机，手里始终留有满额备号应急。
   - **心智模型最直观**：与 Orca 的优先级顺序和 T3 Code 的显式回退链保持一致。

## 已知边界与演进路线

1. **执行机排序不看剩余额度**：`isRunnerEligibleForDispatch` 对账号只做二元判定（可用/受阻），`pickLeastBusyRunner` 依据热项目亲和、活跃任务数与 `defaultMachineId` 排序。账号按优先级顺序逐个用尽。
2. **单机账号全耗尽时的跨机热迁移（`#6144`）**：目前在途 Worker 会话固定绑定在创建工作区的执行机上（`sessionWorkspaceOnRunner`）。如果执行机 A 的同厂商账号全部耗尽而执行机 B 仍有可用账号，任务会先保持 `building` 挂起等待，而不会中途跨机迁移。Backlog Issue `#6144` 已记录基于远端隐藏草稿 `refs/cairn/wip/<sessionId>` 的接力方案：限流或退场前将未提交现场推到隐藏 ref，由执行机 B 拉取恢复并继续完成，交付后自动清理。

## 服务端本机账号

当服务端主机同时承担执行机或执行 OAuth / 设备码登录时，相关逻辑收口在 `apps/server/src/services/machines/server-host-accounts.ts` 及同目录拆分模块（`server-host-accounts-auth.ts`、`server-host-accounts-login.ts`、`server-host-accounts-providers.ts`、`server-host-accounts-store.ts`、`server-host-accounts-types.ts`）。

## 相关决策

- [02. Coordinator、任务与助手编排](/zh-cn/docs/architecture/02-coordinator-and-tasks/)
- [04. 执行机 Daemon 与工作区隔离](/zh-cn/docs/architecture/04-daemon-runners-and-workspaces/)
- [11. Agent ADE 架构对比](/zh-cn/docs/architecture/11-agent-ade-comparison/)
