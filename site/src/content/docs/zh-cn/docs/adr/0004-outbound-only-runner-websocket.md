---
title: "ADR-0004: 纯出站 Runner WebSocket 协议"
description: "Runner 主动出站连接控制面，彻底消除 NAT、家庭宽带与笔记本环境下的入站端口要求。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[04. Runner Daemon 与工作区隔离](/zh-cn/docs/architecture/04-daemon-runners-and-workspaces/)

## 背景

Runner 经常位于家用 Wi-Fi、NAT 之后或随身笔记本上，控制面无法假定能主动 SSH 或 HTTP 回连每台机器。

## 决策

所有 Runner（`apps/daemon/src/machine-client.ts`）统一向 `apps/server`（`apps/server/src/services/machines/machine-wake-hub.ts`、`apps/server/src/routes/machine-callbacks.ts`）发起经鉴权的**纯出站** HTTPS/WSS 连接。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 纯出站 HTTPS/WSS | 穿透 NAT/防火墙；吊销即断；离线自动挂起 | 需要 Runner 可访问控制面 | **采纳** |
| 服务端主动 SSH | 适合静态内网 Linux 集群 | 笔记本/休眠/家庭网络频繁失效，且需集中保存私钥 | 拒绝 |

## 影响与护栏

- 通过 `apps/daemon/src/machine-enroll.ts` 注册并可由 `apps/server/src/services/machines/machine-revoke.ts` 即时吊销。
- 断连后会话原地挂起为 `parked_offline`，重连不递增 `runEpoch`。
- `docs/tla/step-claim/StepClaim.tla` 形式化验证单执行者与停止传播。
