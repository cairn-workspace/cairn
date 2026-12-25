---
title: "ADR-0007: 绑定 Commit 的合并确认卡取代盲目自动合并"
description: "所有交互式合并统一经由绑定精确 SHA 的 ask_user 确认卡发起，新提交到达后旧卡片自动失效。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[03. 合并队列与交付闭环](/zh-cn/docs/architecture/03-merge-queue-and-delivery/)

## 背景

多 Agent 并发推进时，用户在浏览器标签页或聊天软件里点下「合并」按钮时，分支可能已经产生新提交。如果存在多条合并入口或旧审批未绑定 commit SHA，就可能误合未审阅的代码。

## 决策

交互式合并唯一入口为绑定 `mergeSessionId` 与精确 commit SHA 的合并确认卡（`apps/server/src/services/tasks/merge-confirm.ts`），依据 Runner `GitReceipt`（`apps/daemon/src/oar-git-receipt.ts`）构建，并统一通过 `answerChiefQuestion` 执行；新提交到来时旧卡片自动作废并重新发起确认。

## 影响与护栏

- Web、原生端 `nsh`、Slack 与微信体验完全一致，点击过期页面不会误合任何提交。
- `apps/server/test/coordinator-questions-merge-confirm.test.ts` 与 `docs/tla/merge-gate/MergeGate.tla` 守护该不变量。
