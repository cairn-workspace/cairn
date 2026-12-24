---
title: "11. Agent ADE 架构对比"
description: "从架构层对比 Cairn 与 T3 Code、Amp Spaces、Conductor、Vibe Kanban、Crystal / Nimbalyst 等 Agent ADE 范式（而非纯终端 CLI）。"
---

本篇从**架构与协作范式**层面对齐 Cairn 与主流 **Agent ADE（Agentic Development Environment）**——**T3 Code**、**Amp Spaces**、**Conductor**、**Vibe Kanban**、**Crystal / Nimbalyst**，而不把对比对象停留在原生终端 CLI（如裸 Claude Code）。

## Cairn 在 Agent ADE 版图中的位置

多数 ADE 都在用 Worktree 或云端线程解决「多任务并行跑编码 Agent」，但它们在**谁负责编排**、**代码在哪里执行**、**不可逆变更如何把关**以及**状态与计费归谁**四个维度上走向了完全不同的架构。

```mermaid
flowchart TD
  A1["T3 Code / Conductor / Vibe Kanban / Nimbalyst"] --> A2["直控线程、工作区或画布 UI"]
  A2 --> A3["单台本地工作站"]

  B1["Cairn"] --> B2["Coordinator + Commit 绑定合并门禁"]
  B2 --> B3["多机纯出站 Runner"]

  C1["Amp Spaces"] --> C2["共享 Spaces 与 Slack @Amp"]
  C2 --> C3["托管云端线程"]
```

## 架构维度对比矩阵

| 维度 | Cairn | T3 Code | Amp Spaces | Conductor | Vibe Kanban | Crystal / Nimbalyst |
|---|---|---|---|---|---|---|
| **核心范式** | 常驻 Coordinator + 后台任务车队 | 低延迟直控线程控制面 | 多人共享空间与目标协作 | 桌面/云端并行工作区 | 基于 CLI 会话的看板 | 多格式一体化桌面画布 |
| **目标用户** | 单人开发者（单租户） | 单人开发者 | 工程团队 | 个人或小团队 Mac 用户 | 单人开发者 | 单人开发者 |
| **维护状态与协议** | 活跃迭代，Apache-2.0 | 活跃迭代，MIT | 活跃，商业产品 | 活跃，商业产品 | 已公告停更（2026-11） | Crystal 已于 2026-02 废弃，由 Nimbalyst 接替 |
| **执行拓扑** | 单 SQLite 控制面（`apps/server`）+ 纯出站 Runner（`apps/daemon`），跨 Mac / Linux / Windows | 本机 CLI + 可选 T3 Connect | 托管云端 / orb 工作区线程 | 本机 Mac / 云端工作区 | 本地 `npx` 服务 | 本地优先单机工作区 |
| **Harness 适配层** | 单一边界（`packages/oar-runtime`）收口内置 `pi`、Claude Code、Codex 与 ACP | 直接按线程驱动本机已装 CLI | Amp 运行时与托管模型 | Claude Code、Codex、Cursor、OpenCode | 10+ CLI Harness | 基于 Worktree 的会话隔离 |
| **工作区隔离** | Git Worktree + CoW / 依赖复用 | 每线程独立工作区 | 托管工作区线程 | 每工作区独立分支 | 每任务分支 + 预览服务 | 每会话 Git Worktree |
| **合并与安全门禁** | 绑定 Commit SHA 的合并确认卡（`apps/server/src/services/tasks/task-ship.ts`）、回执与 CI 检查 | 线程内交互式 Diff / PR 操作 | Spaces 内团队评审 | 内置 Diff 查看器与 PR 检查 | 内置 Diff 评论与预览 | 编辑器内实时流式审阅 |
| **长期记忆与规范** | 持久记忆 + AutoDream 整合 + Skills/MCP 全局同步 | 线程级上下文 | 工作区级共享指令 | 工作区上下文 | 看板历史记录 | 文档与画布状态 |
| **离席与远程控制** | Tailscale Serve、WebRTC 远程、Slack/微信、原生 `apps/nsh` | 独立桌面、Web、iOS 与 Android 应用 | 团队 Slack `@Amp` 频道 | 桌面/云端工作区 UI | 本地浏览器预览 | 桌面画布为主 |
| **计费与凭证** | Cairn 本体免费；自带订阅与密钥本地加密 | 自带本机 CLI 订阅 | 团队工作区统一计费 | 商业产品 + 自带 Agent | 自带本机 CLI | 编辑器产品计费模式 |

## 关键架构取舍

1. **Coordinator 委派 vs 直控单线程**：T3 Code 与 Conductor 适合你全程盯着每个输出、随时在同一线程切换模型；Cairn 在工作区前面放了一层 Coordinator（`apps/server/src/services/coordinator/`），让你只交代目标、由后台任务并行调研与修改，最后集中审批结论。
2. **多机出站 Runner vs 单机 ADE**：Crystal/Nimbalyst 与 Vibe Kanban 围绕单台工作站展开；Cairn 通过纯出站 WebSocket（`packages/shared/src/protocol/machine-wire.ts`）解耦控制面与执行面，让笔记本、常驻 Mac mini 和 Linux VPS 协同接单且无需开放入站端口。
3. **单租户自有数据 vs 团队云空间**：Amp Spaces 针对多人共看线程和统一账单优化；Cairn 刻意坚持单租户本地 SQLite（`apps/server/src/db/client.ts`）与本地加密密钥，保证代码、记忆与个人订阅不进多租户托管后端。
4. **绑定 Commit 的合并门禁 vs 交互式编辑**：Conductor 与 Nimbalyst 在实时手工改码/写文档上体验极佳；Cairn 面向异步交付——任务产出回执和 Diff，合并确认严格绑定最新 Commit SHA，一旦有新提交，旧卡片自动失效。

## 什么时候选其他 ADE 更合适

- **选 T3 Code**：想要原生 iOS / Android 应用，以及零多余编排层的超快直控线程界面。
- **选 Amp Spaces**：团队多人需要共看同一批实时线程、在 Slack `@Amp` 协作并统一结算账单。
- **选 Conductor**：日常主力包含 Cursor 或 OpenCode，偏好打磨成熟的商业 Mac 工作区与内置 Diff / PR 评审体验。
- **选 Nimbalyst（Crystal 继任者）**：希望在同一个画布里亲手联动编辑 Monaco 代码、Markdown、表格和 Excalidraw 图。
- **选 Cairn**：看重 Apache-2.0 全部源码可控、需要跨任务记忆与 AutoDream 纠偏、手头有多台 Mac / Linux / Windows 机器并行接单、希望继续用已有订阅，并在手机 Tailscale 或微信/Slack 上安全拍板合并。

## 延伸单项对比指南

- [Cairn 对比 Conductor 与 Vibe Kanban（中文）](/zh-cn/guides/cairn-duibi-conductor-vibe-kanban/)
- [Cairn vs Amp Spaces（英文）](/guides/cairn-vs-amp-spaces/)
- [Cairn vs T3 Code（英文）](/guides/cairn-vs-t3-code/)
- [Cairn vs Crystal / Nimbalyst（英文）](/guides/cairn-vs-crystal/)

## 相关架构决策

- [06. 模型、账号、限额与路由调度](/zh-cn/docs/architecture/06-models-accounts-and-routing/)
- [ADR-0001: 坚持 Git Worktree + CoW 而非 LayerFS](/zh-cn/docs/adr/0001-git-worktree-and-cow-over-layerfs/)
- [ADR-0002: 通过单一边界隔离 @botiverse/oar](/zh-cn/docs/adr/0002-single-oar-runtime-boundary/)
- [ADR-0004: 纯出站 Runner WebSocket 协议](/zh-cn/docs/adr/0004-outbound-only-runner-websocket/)
- [ADR-0007: 绑定 Commit 的合并确认卡](/zh-cn/docs/adr/0007-confirmed-merge-card-over-auto-ship/)
