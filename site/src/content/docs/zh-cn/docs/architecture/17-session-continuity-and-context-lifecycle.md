---
title: "17. 会话连续性、上下文生命周期与交接"
description: "Cairn 的四正交面解耦、四级连续性阶梯、单一真源所有权矩阵、类型化零编假话交接、有指针预算裁剪、Prompt-Cache 策略与防复发护栏。"
---

Cairn 统一约束 Coordinator、Worker、Helper 与 SideChat 会话在空闲回收、上下文增长、切换账号或模型、迁移执行机以及原生会话失效时如何保住上下文。这套契约防止静默白纸冷启、杜撰停机原因、盲目硬截断历史，以及在零改动回合后误删原生会话存储。

## 四个正交面

线程身份、原生执行上下文、任务与代码交付、工作区与存储保留必须彻底分离。把任意两面绑死，都会把一次常规回合结束或空改动变成上下文丢失。

```mermaid
flowchart LR
  Identity["1. 线程身份 (session.id / chief_thread.id + runEpoch)"] --> ControlPlane["控制面 SQLite"]
  Context["2. 原生上下文 (nativeSessionId + machineId/runtime/accountId)"] --> Harness["Harness 存储与血缘"]
  Delivery["3. 任务与代码交付 (Todo.phase / todo.mode + GitReceipt)"] --> Receipt["Runner 净树差异"]
  Retention["4. 存储保留 (临时 Worktree 与持久化会话存储)"] --> Disk["TTL 与归档生命周期"]
```

| 正交面 | 唯一权威真源 | 负责什么 | 禁止越界负责什么 |
| --- | --- | --- | --- |
| 线程身份 | 控制面 SQLite（`session`、`chief_thread`） | 逻辑会话 ID 与单调递增的 `runEpoch` | 判断底层模型原生历史是否仍然可用 |
| 原生执行上下文 | 控制面血缘存储 + Harness 原生会话存储 | 绑定在 `(machineId, runtime, accountId)` 上的 `nativeSessionId` | 判断本轮代码变更是否需要合并 |
| 任务与代码交付 | `Todo.phase` / `todo.mode`（`#7818`）与 Runner `GitReceipt` | 完成权属与是否存在可交付差异（`hasDeliverableDiff`、`diffEvidenceStatus`） | 判断能否销毁持久化原生会话目录 |
| 工作区与存储保留 | Daemon 回收策略（`workspace-reclaim.ts`） | 干净临时 git worktree 的 LRU 回收 vs 持久化原生会话目录保留 | 结束逻辑会话或清空对话记忆 |

**零改动不变量**：本轮没有可交付树差异，只代表“无需合并”，绝不授权删除持久化原生会话目录（如 Pi agent 目录）、检查点或追加式事件流。干净的临时 worktree 可在磁盘吃紧时按 LRU 回收并随时重建；持久化会话存储必须保留到任务显式归档、删除或超长 TTL 到期。

## 四级连续性阶梯

每一次追问、唤醒或切换都进入同一条确定性阶梯，从最低成本的原位保留逐步升级到显式恢复。

```mermaid
flowchart TD
  Start["下一轮 / 追问 / 切换"] --> SameCtx{"machineId、runtime、accountId 相同且存在 nativeSessionId?"}
  SameCtx -->|是| L0["Level 0: 原生直接恢复 (openOarRuntimeSession)"]
  L0 --> ReopenOk{"恢复是否成功?"}
  ReopenOk -->|是| Watermark{"上下文是否逼近水位线?"}
  Watermark -->|否| Direct["仅发送追问或极简续接指令 (不重复注入全量 brief)"]
  Watermark -->|是| CanCompact{"是否支持 manualCompaction?"}
  CanCompact -->|是| L1["Level 1: 原位原生压缩 (同一 nativeSessionId)"]
  L1 --> Direct
  CanCompact -->|否| L2["Level 2: 计划内换会话 (独立总结器产出 ContinuationCheckpoint)"]
  SameCtx -->|否| Intentional{"是否为计划内切换或轮换?"}
  Intentional -->|是| L2
  ReopenOk -->|否: 显式失效| L3["Level 3: 回报 resume_invalidated(reason, gitSummary)"]
  Intentional -->|否: 句柄缺失或隔离| L3
  L3 --> Pipeline["控制面单一 Checkpoint 恢复管线"]
  L2 --> Fresh["干净新原生会话 + checkpoint + 最新追问"]
  Pipeline --> Fresh
```

1. **Level 0 — 原生直接恢复**：当 `(machineId, runtime, accountId)` 一致且存在 `nativeSessionId` 时，冷启动与重开统一经由 `openOarRuntimeSession` 单一接缝，确保可拒绝可选参数（如 `endTurnProcessesOnAbort`）被一致剥离。无论落盘快照处于 `disposed`、`warm_idle` 还是 `active`，都先尝试原生恢复。当 `resumeDisposition` 为 `direct-resumed` 时，只发送用户追问或极简续接指令，不再重复注入全量交接摘要。
2. **Level 1 — 原位原生压缩**：在支持 `manualCompaction: supported` 的 harness（`claude`、`codex`、`pi`）上，当上下文接近窗口余量时，在同一条 `nativeSessionId` 内原地压缩并继续，不切换会话。
3. **Level 2 — 计划内换会话（Checkpoint 交接）**：遇到模型/运行时切换、跨机迁移、后台空闲压缩，或不支持 `manualCompaction` 的 harness（如 Antigravity）越过容量阈值时，严格分离**总结者**与**执行者**：在健康的总结路由或目标账号上（绝不使用已耗尽的源账号）生成持久化结构化 `ContinuationCheckpoint`，再以 `resumePolicy: 'fresh_with_checkpoint'` 启动干净新会话，仅携带 Checkpoint 与最新追问。
4. **Level 3 — 显式失效恢复**：当原生上下文物理上不可用（`SessionNotFound`、`ResumeCwdError`、history-only 错误、跨账号隔离、句柄过期或无可用上下文的配额转移）时，在 `resumePolicy: 'resume_or_report'` 下，Runner 禁止静默白纸冷启，必须回报 `resume_invalidated(reason, gitSummary)`。控制面将所有失效情形收口到单一 Checkpoint 恢复管线，数据源为追加式事件流与 Runner 上报的真实 git 摘要。

## 单一真源（SSOT）所有权矩阵

| 领域事实 | 唯一权威真源 | 派生缓存（可重建） | 禁止的反模式 |
| --- | --- | --- | --- |
| 对话与事件流 | SQLite `chief_message`（Coordinator）与 `OarStreamStore` JSONL（Worker） | 内存尾部投影 | 直接切片未合并的流式分片，或在 `.meta.json` 中存可变控制状态 |
| 原生会话血缘 `(machineId, runtime, accountId, nativeSessionId)` | 控制面数据库（`session` 与血缘存储） | Runner `WorkerPersistedState` 本地重连缓存 | 三方状态漂移，或由 daemon 自行猜测、跨账号复用句柄 |
| 可交付代码变更与 git 状态 | Runner `apps/daemon/src/oar-git-receipt/`（`netTreeDiff`、`hasDeliverableDiff`、`diffEvidenceStatus`） | 服务端缓存的回执字段 | 服务端对执行机工作区本地跑 `git`（`oar-handoff-facts.ts`），或在四个服务端文件里重复判空提交 |
| 续接检查点 | 持久化结构化检查点记录（`compaction` marker / worker checkpoint） | 总结器不可用时的确定性结构化回退 | 每次用正则临时拼散文，或在 epoch 重启时覆盖排队追问 |
| 任务完成 vs 回合结束 | `Todo.phase` + `todo.mode` vs `OarSessionStatus` | UI 状态徽章与复盘摘要 | 把 `ENDED_PHASES` worktree 回收与删除原生会话目录绑死 |

## 真实性与类型化交接契约

每次交接必须携带强类型 `HandoffReason`：

```ts
type HandoffReason =
  | 'owner_followup'
  | 'quota_exhausted'
  | 'model_mismatch'
  | 'account_switch'
  | 'model_switch'
  | 'runner_changed'
  | 'runtime_changed'
  | 'context_compaction'
  | 'session_invalidated';
```

所有交接与恢复边界遵循五条规则：

1. **按原因渲染文案**：标题与续接指令严格由 `HandoffReason` 决定；严禁把 HTTP 429 配额文案套用到 `model_mismatch`、`owner_followup` 或 `warm_idle` 兄弟会话迁移上。
2. **错误证据严格限定 epoch**：仅从当前失败的 `runEpoch` 读取错误行；严禁倒序抓取无关的历史 `error` 记录冒充本次停机原因。
3. **如实标注未知状态**：缺失信息输出显式 `unavailable` 或 `unknown` 标记与具体原因，严禁输出 `Not verified yet`、杜撰限流说明或硬编码本地化散文模板。
4. **保留排队追问**：epoch 重启时把排队中的主人追问与检查点一并保留，不得丢弃任何一方。
5. **Fail-Closed 错误分类**：仅明确的句柄失效错误允许进入 Level 3 失效恢复；`UnsupportedOptionError`、鉴权失败、配置错误与未知错误必须直接暴露，不得静默冷启替换。

## 上下文预算与无损钻取契约

严格区分**协议/输入校验硬限**（以 HTTP 400 或 schema 错误拒绝超长输入，例如标题、URL、密钥长度）与**上下文投影预算**（对持久化记录、工具输出、记忆文件或 CI 日志的有界视图）。

所有上下文投影预算遵守四条不变量：

1. **先规范化合并再切窗口**：先合并相邻流式 assistant 分片再计数与切片，禁止直接对原始 JSONL 帧执行 `.slice(-N)`。
2. **显式声明截断**：输出 `truncated: true` 与省略数量或区间（对齐 SideChat `/btw` 的 `contextTruncated` 与 `mcp-result-gate.ts`）；禁止静默丢弃上下文（如 `MEMORY.md` 前缀读取或影子增量回合）。
3. **附带真实可调用回查指针**：每条省略标记必须指向真实工具（`read_history`、`inspect_task` 或 8 KB MCP 门禁的 `query_result(resultId)`），禁止 `goal clipped` 这类不存在的占位符。
4. **保留诊断尾部**：CI 日志、错误栈、Worker 结束日志与子代理汇报必须保留尾部（或头加尾），确保根因与最终结论不被砍掉。

## Prompt-Cache 经济学与 Harness 能力矩阵

以下能力核实自 `packages/oar-runtime` 使用的 `@botiverse/oar` 声明：

| Harness | 原生恢复 | `manualCompaction` | `contextUsage` | `sideQuestion` | 同机共享历史 |
| --- | --- | --- | --- | --- | --- |
| `claude` | 支持 | `supported`（`activeTurn: 'reject'`） | `tokens`、`contextWindow` | 支持 | `_shared/projects` 软链 |
| `codex` | 支持 | `supported`（`activeTurn: 'reject'`） | `tokens`、`contextWindow` | 不支持 | `_shared/sessions` 软链 |
| `pi` | 支持 | `supported`（`activeTurn: 'reject'`） | `tokens`、`contextWindow` | 不支持 | 按会话独立 agent 目录（必须在 worktree 回收时保留） |
| `antigravity` | 支持 | `unsupported`（暂无已验证完成契约） | `tokens`、`contextWindow` | 不支持 | `_shared/conversations` 软链 |
| 通用 ACP | 视适配器而定 | `unsupported`（`ACP_MANUAL_COMPACTION`） | 视适配器而定 | 不支持 | 视适配器而定 |

缓存友好规则：

1. **直接恢复零注入**：`direct-resumed` epoch 已保有完整原生对话，不再注入冗余交接 brief，避免浪费未命中缓存的输入 token。
2. **不因切账号单独做压缩**：切换 OAuth 账号本身会使供应商作用域内的 Prompt Cache 失效，若每次切账号都先跑一轮压缩，反而多付一次未缓存总结开销并永久丢失细节。对不支持 `manualCompaction` 的 harness（如默认回退窗口为 `500K` 的 Antigravity），采用按体积滞回的策略（`#7846`）：
   - 低于 `250K` token 且可原生恢复：`resume_direct`。
   - 介于 `250K` 与 `min(340K, floor(0.68 * contextWindow))`（保留输出余量）之间且可原生恢复：`resume_then_idle_compact`。
   - 达到或超过 `340K` token，或超过阈值且无法原生恢复：在健康的目标账号上先执行 `compact_handoff`，再打开新原生会话。
3. **不在已耗尽源账号上做总结**：压缩总结仅运行在健康目标账号或已配置总结路由上，绝不在触发 HTTP 429 或鉴权失败的源账号上执行。
4. **保持 SideChat 不污染缓存**：`/btw` 保持不落盘、不改动主对话前缀（`persisted: false`、`cacheSafe: true`）。

## 先例对比与单路径收敛路线

| 维度 | Claude Code | Codex | Amp | Paseo | Orca | Cairn 目标 |
| --- | --- | --- | --- | --- | --- | --- |
| 原生恢复 | `--resume` | `thread/resume` | 线程恢复 | daemon 持有会话 | 托管 CLI 会话 | 统一剥离可选参数的 `openOarRuntimeSession` 接缝 |
| 上下文压缩 | 原位 `/compact` | 原位 `thread/compact/start` | handoff / 子线程 | 视供应商而定 | 手动 / 新开 | 支持者走 Level 1 原位压缩；其余走 Level 2 Checkpoint |
| 账号 / 机器切换 | 手动 | 手动 | 模型路由 | 配额中继 | 优先级隔离目录 | 同机共享历史 + 缓存滞回 + 类型化交接 |
| 失效恢复 | 报错 / 手动重开 | 报错 / 手动重开 | 新线程链接 | 中继重连 | 新会话 | 显式 `resume_invalidated` 握手 -> 单一 Checkpoint 管线 |

`main` 现存分散路径按如下方案收敛：

| 当前分散路径 | 现状问题 | 目标单一路径 |
| --- | --- | --- |
| Coordinator 冷交接与压缩（`oar-coordinator-supervisor/prompts.ts`、`compaction.ts`、`compaction-summary.ts`） | 独立硬切阈值，过滤掉 `handoff_memo` system 行，回退用关键词正则拼散文 | 共享 `ContinuationCheckpoint` schema + `HandoffReason` + Coordinator 转录适配器 |
| 线程 `/handoff` 备忘（`thread-handoff.ts`） | 仅支持英文正则抽取，未命中硬写 `'Not verified yet'` | 复用同一检查点 schema 与如实 `unavailable` 标记 |
| Worker 手动 429 交接（`oar-session-handoff.ts`、`oar-handoff-facts.ts`） | 服务端仍在 `oar-handoff-facts.ts` 对执行机工作区跑本地 `git diff --stat`；`targetAccountId` 参数未消费 | 单一 Worker 交接计划构建器，只消费 Runner `GitReceipt` 摘要 |
| Worker 自动切号摘要（`automatic-account-switch.ts`） | 把 `model_mismatch` 与 `warm_idle` 兄弟会话塞进 429 模板；有排队追问时丢弃 brief（`#7846`） | 统一交接计划 + `resumeDisposition`（`direct-resumed` 跳过全量 brief） |
| Worker 打开/重开回退（`adapter-helpers.ts`、`adapter-lifecycle-open.ts`） | 兜底 `unknown` 错误仍默认 `recoverableByColdOpen: true` 并静默冷启，而非显式回报失效 | 单一 `openOarRuntimeSession` 接缝（已在 `#7829` 落地）+ Fail-Closed 分类器 + `resume_invalidated` |
| 交付与回收（`worker-todo-sync-lifecycle.ts`、`workspace-reclaim.ts`） | `ENDED_PHASES` 在零改动回合后删掉 Pi agent 目录（`#7818`） | Runner `hasDeliverableDiff` + `diffEvidenceStatus` 与原生会话保留解耦 |
| 分散的截断函数（`cold-slim.ts`、`pr-autofix.ts`、`subagent.ts`、`memory-journal.ts`、`agent-browser.ts`） | 无指针头截/尾截或静默丢弃前缀 | 共享预算投影 helper（显式 `truncated`、真实指针、保留尾部） |

相关 issue 协同状态：`#7815`（`#7829`）已落地重开参数剥离、`(runtime, accountId)` 失配保护、`WorkerResumeAndEmptyCommit.tla` 与零文件提交收口；`#7818` 跟踪完成权属（`todo.mode` + `complete_task`），`#7846` 跟踪统一账号切换交接、`resumeDisposition` 与 Antigravity `500K` 压缩阈值。

## Correction Ladder 护栏落地

| 层级 | 防护目标 | 具体检查 / 目标 |
| --- | --- | --- |
| 1. 代码类型与接缝 | 让非法状态无法表达 | 强类型 `HandoffReason`、`ResumePolicy`、`ResumeDisposition`、`DiffEvidenceStatus`；单一打开/重开接缝；共享分片合并与钻取预算 helper |
| 2. CI 静态门禁 | 合并前拦截回退 | 禁止服务端对执行机工作区调 `git`；禁止默认 `recoverableByColdOpen: true` 兜底；禁止对原始流 `.slice(-N)`；执行 `arch-doc-sync-gate.mjs` 与 `sync-site-architecture.mjs --check` |
| 3. Layer 1 TLA+ 与 `Mut` 负对照 | 证明并发交错不变量 | 既有：`OarFollowupLifecycle.tla`、`AccountPoolRotation.tla`、`CoordinatorAccountAndMergeWake.tla`、`WorkerResumeAndEmptyCommit.tla`（`reopenWithoutStrip`、`crossAccountNativeResume`、`emptyCommitStuckWaitingMerge`）；目标模型覆盖 Worker 连续性、切换压缩与完成权属，负对照包含 `silentColdFallback`、`summarizeOnExhausted`、`fullBriefOnDirectResume`、`reclaimDeletesNativeSessionStore`、`fabricatedHandoffReason` |
| 4. Layer 2/3 验证 | 证明真实运行行为 | `red-on-parent` 回归测试、预算与阈值单调性及分片合并的确定性属性测试、兄弟实体隔离测试与隔离 CLI 实跑 |

## 相关文档

- [02. Coordinator、任务与助手编排](/zh-cn/docs/architecture/02-coordinator-and-tasks/)
- [03. 合并队列与交付闭环](/zh-cn/docs/architecture/03-merge-queue-and-delivery/)
- [04. 执行机 Daemon 与工作区隔离](/zh-cn/docs/architecture/04-daemon-runners-and-workspaces/)
- [05. OAR 运行时与 Harness 边界](/zh-cn/docs/architecture/05-oar-runtime-and-harnesses/)
- [06. 模型、账号、限额与路由调度](/zh-cn/docs/architecture/06-models-accounts-and-routing/)
- [13. 故障模式与恢复矩阵（FMEA）](/zh-cn/docs/architecture/13-failure-modes-and-fmea/)
- [14. 领域事件与状态目录](/zh-cn/docs/architecture/14-domain-events-and-state-catalog/)
