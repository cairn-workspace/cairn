---
title: "03. 合并队列与交付闭环"
description: "基于 Daemon GitReceipt、绑定精确 commit SHA 的 ask_user 合并确认卡与按分支串行的合并队列。"
---

不可逆的合并动作绝不会在主人不知情时静默执行。Cairn 在每个项目的同一目标分支上强制串行合并，并将确认卡片严格绑定到精确的 commit SHA，依赖 Runner 采集的真实 Git 回执而非模型自述。

## 合并确认时序

```mermaid
sequenceDiagram
  participant W as Worker 会话
  participant R as Runner (oar-git-receipt)
  participant S as 服务端 (task-ship / merge-queue)
  participant O as 主人 (Web / nsh / 聊天应用)

  W->>R: 完成修改并通过检查
  R->>R: 推送分支并生成 GitReceipt (head/base SHA 与 diff)
  R-->>S: 回传权威 GitReceipt
  S->>O: 生成绑定 mergeSessionId 与精确 commit SHA 的合并确认卡
  Note over S,O: 若后续产生新提交，旧卡片自动作废并重新发起确认
  O->>S: 点击确认合并 (统一经 answerChiefQuestion)
  S->>S: startConfirmedMerge 校验 SHA 并入队 merge-queue
  S->>R: 执行基线追赶或合并步骤
  R-->>S: 回传推送/合并结果回执
  S->>S: 任务收敛为 done 并推进 advanceMergeQueues
```

## 核心模块

| 模块 | 职责 |
|---|---|
| `apps/daemon/src/oar-git-receipt.ts`、`apps/daemon/src/oar-git-receipt/` | 采集可验证的 Git 状态（`build-receipt.ts`、`remote-git.ts`、`remote-landing.ts`、`custom-ship.ts`） |
| `apps/server/src/services/tasks/merge-confirm.ts` | 构建合并确认卡（`mergeCardOf`）并原子校验批准（`startConfirmedMerge`） |
| `apps/server/src/services/tasks/merge-queue.ts` | 同项目同目标分支严格串行合并；处理停止/取消后的队列收尾 |
| `apps/server/src/services/tasks/task-ship.ts` | 规划并向所属 Worker 会话下发交付与合并指令 |
| `apps/server/src/services/projects/main-catch-up.ts` | 当基线分支前进时执行 `testMerge` 预检并回传冲突详情 |
| `apps/server/src/services/tasks/build-pr-probe.ts`、`thread-pr.ts` | 跟踪外部 GitHub PR 状态并回链任务对话 |
| `apps/server/src/services/integrations/autonomous-merge.ts` | 仅在项目显式开启时使用的受控自动合并路径 |

## 不变量

1. **同分支单一合并**：`apps/server/src/services/tasks/merge-queue.ts` 确保同一项目同一目标分支不会并发竞态写入。
2. **过期点击不会合错提交**：新提交到达后旧卡片失效，原子核验 `mergeSessionId` 与 commit SHA。
3. **回执优于文本**：交付判断只信任 `apps/daemon/src/oar-git-receipt.ts` 产出的 `GitReceipt`，不解析自然语言。
4. **停止/归档自动解阻塞**：会话停止、归档或释放时触发 `endMergeOfStoppedSession`、`settleStoppedMerge` 与 `advanceMergeQueues`，队列永不卡死。
5. **TLA+ 形式化背书**：仓库自身的合并门禁模型沉淀在 `docs/tla/merge-gate/`（`MergeGate.tla`、`LocalLanding.tla`），并由 `scripts/ops/landing/land.mjs` 执行。

## 相关决策

- [ADR-0007: 绑定 Commit 的合并确认卡取代盲目自动合并](/zh-cn/docs/adr/0007-confirmed-merge-card-over-auto-ship/)
- [ADR-0008: TLA+ 形式化模型与棘轮 CI 门禁](/zh-cn/docs/adr/0008-formal-tla-and-ratchet-ci-gates/)
