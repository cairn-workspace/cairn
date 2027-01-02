---
title: "03. 落地授权与交付闭环"
description: "将主人落地授权与仓库自有合并执行解耦，基于精确 commit SHA 绑定、Daemon GitReceipt 与客观 PR 合并状态完成交付收敛。"
---

不可逆的合并动作绝不会在主人不知情时静默执行。Cairn 将**落地授权**与**合并执行**彻底解耦：确认卡片严格绑定到精确的 commit SHA，授权通过后直接下发给所属 Worker 并由目标仓库自有机制执行排队与合并，交付收敛只信任执行机采集的真实 Git 回执与代码托管平台的 PR 合并状态，而非模型自述。

## 绑定提交的落地确认时序

```mermaid
sequenceDiagram
  participant W as Worker 会话
  participant R as 执行机 (oar-git-receipt)
  participant S as 服务端 (merge-confirm / task-ship)
  participant O as 主人 (Web / nsh / 聊天应用)

  W->>R: 完成修改并通过检查
  R->>R: 推送任务分支并生成 GitReceipt (head/base SHA 与 diff)
  R-->>S: 回传权威 GitReceipt
  S->>O: 生成绑定 mergeSessionId 与精确 commit SHA 的合并确认卡
  Note over S,O: 若后续产生新提交，旧卡片自动作废并重新发起确认
  O->>S: 点击确认合并 (统一经 answerChiefQuestion)
  S->>S: startConfirmedMerge 校验精确 head SHA 并记录 ownerMessageId
  S->>R: 下发仓库自有落地流程（落地脚本、GitHub Merge Queue 或 PR 合并）
  R-->>S: 回传推送/合并结果回执或 PR 已合并状态
  S->>S: 任务收敛为 done 并执行幂等收尾对账
```

## 核心模块

| 模块 | 职责 |
|---|---|
| `apps/daemon/src/oar-git-receipt.ts`、`apps/daemon/src/oar-git-receipt/` | 采集可验证的 Git 状态（`build-receipt.ts`、`remote-git.ts`、`remote-landing.ts`、`custom-ship.ts`） |
| `apps/server/src/runtime/coordinator/merge-authority.ts` | 在授权落地前校验主人的显式批准引文（`ownerQuote`） |
| `apps/server/src/runtime/tasks/merge-confirm.ts` | 构建合并确认卡（`mergeCardOf`）并原子校验批准（`startConfirmedMerge`） |
| `apps/server/src/runtime/tasks/task-ship.ts` | 校验精确 `headSha`（漂移时返回 `409 head-moved`）、向所属 Worker 下发仓库自有落地指令并执行重启/停止后的幂等对账（`advanceMergeQueues`） |
| `apps/server/src/state/projects/main-catch-up.ts` | 当基线分支前进时执行 `testMerge` 预检并回传冲突详情 |
| `apps/server/src/runtime/tasks/pr-autofix.ts`、`build-pr-probe.ts`、`thread-pr.ts` | 跟踪外部 GitHub PR 状态并仅在客观 `merged: true` 时收敛 `waiting_merge` / `needs_input` 任务 |

## 不变量

1. **由仓库自有机制统一排队与落地（无竞态的 Cairn 内部合并队列）**：Cairn 已下线旧版按项目串行的 `merge-queue.ts`，且 `buildDefaultShipPrompt` 不再硬编码直推受保护基线分支；排队、检查与合并完全交由目标仓库自身的落地脚本、GitHub Merge Queue 或 PR 合并流程执行。
2. **过期点击不会合错提交**：新提交到达后旧卡片失效，`answerChiefQuestion` 与 `startOarSessionShip` 原子核验 `mergeSessionId` 与精确 commit SHA（不匹配即拒绝 `409 head-moved`）。
3. **回执优于文本**：交付判断只信任 `apps/daemon/src/oar-git-receipt.ts` 产出的 `GitReceipt` 与代码托管平台的 `merged: true` 客观状态，不解析自然语言。
4. **重启、停止与归档的幂等对账**：会话停止、归档或释放时触发 `settleStoppedMerge` 与 `advanceMergeQueues`，清理历史遗留的 `queued` 字段并依据客观 Git/PR 状态收敛已停止的 `shipping` 会话。
5. **TLA+ 形式化背书**：当前 squash 与 PR 落地收敛不变量由 `docs/tla/runtime/SquashAndPrMergeSettle.tla` 建模，合并队列安全由 `scripts/ops/landing/merge-queue-invariants.test.mjs` 守卫；`docs/tla/merge-gate/`（`MergeGate.tla`、`LocalLanding.tla`）为已退役的早期本地门禁历史模型（`coverage.json` 已标记 `retired`）。
