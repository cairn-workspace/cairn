---
title: "ADR-0001: 坚持 Git Worktree + CoW，不引入 LayerFS"
description: "保持 Git worktree 与 CoW 依赖模板复用作为唯一工作区隔离路径，不增加双后端抽象。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[04. Runner Daemon 与工作区隔离](/zh-cn/docs/architecture/04-daemon-runners-and-workspaces/)

## 背景

在单机或多台 Runner 上并发运行几十个 Agent 会话时，需要工作区隔离与快速依赖准备。此前讨论过是否新增 `WorkspaceProvider` 抽象并引入 `LayerFSProvider` 与 Git worktree 并存。

## 决策

保留 **Git worktree + 文件系统写时复制（CoW）/ 依赖模板复用**（`apps/daemon/src/workspace/prepare.ts`、`apps/daemon/src/workspace-deps-template.ts`）作为单一工作区路径，不引入 `LayerFSProvider` 双实现。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| Git worktree + CoW / 模板缓存 | 原生兼容 macOS / Linux / Windows；零内核/FUSE 依赖；Claude Code / Codex / 编辑器直接可读 | 需要做好模板缓存与自动磁盘回收 | **采纳** |
| `LayerFSProvider` 双实现 | 快照分支语义 | 增加内核/守护进程复杂度与跨平台维护双倍成本 | 拒绝 |
| 每任务独立 Docker 容器 | 强进程隔离 | 拖慢冷启动、降低密度、复杂化本机凭据与桌面体验 | 拒绝 |

## 影响

- 每个任务在 `<CAIRN_HOME>/workspaces/<conversationId>` 下拥有标准 worktree 与独立端口区间（`apps/daemon/src/workspace-port-allocator.ts`）。
- 磁盘通过 `apps/daemon/src/workspace/reclaim.ts` 与 `apps/server/src/services/machines/machine-workspaces.ts` 基于 `isEndedPhase` 自动回收。

## 验证护栏

- `apps/server/test/machine-workspaces.test.ts` 保护回收边界。
- `docs/tla/runtime/ProjectWorktreePlacement.tla` 建模工作区放置不变量。
