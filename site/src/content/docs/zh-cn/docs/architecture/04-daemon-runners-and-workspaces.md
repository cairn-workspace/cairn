---
title: "04. Runner Daemon 与工作区隔离"
description: "纯出站 Daemon 接入协议、独立 Git Worktree + CoW 依赖模板复用、端口分配器与自动磁盘回收。"
---

每台负责执行代码的机器都会运行 `apps/daemon`（`cairn-runner`）。Runner 从不向控制面开放入站端口，而是主动出站连接 `apps/server`，为每个任务创建独立的 git worktree，并在任务完结后自动回收磁盘空间。

## Runner 与工作区架构

```mermaid
flowchart TD
  S["控制面 (apps/server)"]
  Wake["machine-wake-hub"] -->|"出站 WSS 通道"| Client["machine-client.ts"]
  Enroll["machine-enroll.ts / machine-credential.ts"] --> Client
  Client --> OarRunner["machine-oar-runner.ts"]
  OarRunner --> Prepare["workspace/prepare.ts"]
  Prepare --> Deps["workspace-deps-template.ts (CoW / 模板复用)"]
  Prepare --> Ports["workspace-port-allocator.ts"]
  Prepare --> Hooks["workspace-hooks.ts / workspace-include.ts"]
  OarRunner --> Disk["workspace-disk.ts 与 workspace/reclaim.ts"]
  OarRunner --> Sync["skills-mcp-sync.ts"]
  OarRunner --> Receipt["oar-git-receipt.ts"]
```

## 注册与在线状态

1. **注册换证**：`apps/daemon/src/machine-enroll.ts` 用一次性注册码换取持久化机器凭据，由 `apps/server/src/routes/machine-auth.ts` 与 `apps/server/src/services/machines/machine-credential.ts` 校验。
2. **出站唤醒通道**：`apps/daemon/src/machine-client.ts` 维持到 `apps/server/src/services/machines/machine-wake-hub.ts` 和 `apps/server/src/routes/machine-presence.ts` 的长连接。
3. **结果回调**：流事件、工具结果与产物经由 `apps/server/src/routes/machine-callbacks.ts` 回传，协议定义统一在 `packages/shared/src/protocol/machine-wire.ts`。
4. **吊销**：`apps/server/src/services/machines/machine-revoke.ts` 可立即作废凭据并切断新任务派发。

## 工作区隔离与 CoW 策略

每次任务运行都在 `<CAIRN_HOME>/workspaces/<conversationId>` 下获得独立工作区：

- **独立 Worktree（`apps/daemon/src/workspace/prepare.ts`、`apps/daemon/src/workspace/paths.ts`）**：从缓存仓库基线切出独立分支与 worktree，绝不污染用户的原始目录。
- **CoW 依赖模板复用（`apps/daemon/src/workspace-deps-template.ts`）**：在支持写时复制的文件系统上复用依赖模板缓存，避免每个任务重复拷贝数 GB 的 `node_modules`。
- **动态端口分配（`apps/daemon/src/workspace-port-allocator.ts`）**：为并发任务分配互不冲突的本地端口，防止多个开发服务器撞端口。
- **初始化钩子（`apps/daemon/src/workspace/setup-env.ts`、`apps/daemon/src/workspace-hooks.ts`、`apps/daemon/src/workspace-include.ts`）**：按白名单同步本地忽略文件并执行环境准备钩子。
- **磁盘水位与自动回收（`apps/daemon/src/workspace-disk.ts`、`apps/daemon/src/workspace/reclaim.ts`、`apps/server/src/services/machines/machine-workspaces.ts`）**：仅回收处于 `ENDED_PHASES`（`done`、`stopped`、`closed`）且对应 OAR 会话已终结的工作区，严格跳过仍在运行或等待中的会话。

## 运维与自更新

- **进程托管**：`apps/daemon/src/supervisor.ts`、`apps/daemon/src/runner-service.ts`、`infra/launchd/com.xiechimon.cairn-daemon.plist.template` 与 `apps/daemon/src/runner-launch-agent.ts`。
- **自动更新**：`apps/daemon/src/self-update.ts`（`archive.ts`、`install.ts`、`state.ts`）配合 `self-update-bootstrap.ts` 与 `self-update-shim.ts`。
- **防休眠与诊断**：`apps/daemon/src/task-sleep-prevention.ts` 与 `apps/daemon/src/doctor.ts`（`cairn-runner doctor`）。

## 相关决策

- [ADR-0001: 坚持 Git Worktree + CoW，不引入 LayerFS](/zh-cn/docs/adr/0001-git-worktree-and-cow-over-layerfs/)
- [ADR-0004: 纯出站 Runner WebSocket 协议](/zh-cn/docs/adr/0004-outbound-only-runner-websocket/)
- [05. OAR 运行时与 Harness 边界](/zh-cn/docs/architecture/05-oar-runtime-and-harnesses/)
