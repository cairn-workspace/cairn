---
title: "08. 外部集成、IM、定时与电脑控制"
description: "GitHub App、Composio、MCP 连接器、Slack/微信渠道、定时/Webhook 自动化以及浏览器、桌面 CUA 与 PTY 控制面。"
---

除了读写 Git 仓库，Cairn 还通过统一的服务端/Runner 契约接入外部 SaaS、聊天软件、定时任务、无头与自有浏览器、原生桌面操作以及交互式终端。

## 集成与设备控制全景

```mermaid
flowchart TD
  Server["apps/server"]
  Server --> Github["GitHub App / OAuth / 设备码"]
  Server --> Mcp["MCP 与 Composio 连接器"]
  Server --> Im["聊天渠道 (Slack / 微信)"]
  Server --> Sched["定时任务 (Cron / Webhook)"]
  Server --> Actions["外部动作提案 (external-effects.ts)"]
  Server --> RemoteDev["设备桥接 (浏览器 / 桌面 / PTY)"]
  RemoteDev --> Runner["apps/daemon"]
  Runner --> Headless["无头浏览器 (agent-browser)"]
  Runner --> OwnChrome["自有 Chrome 伴侣扩展"]
  Runner --> Cua["桌面 CUA (apps/daemon/src/desktop)"]
  Runner --> Pty["交互式 PTY (pty-session-manager.ts)"]
```

## 外部集成（`apps/server/src/services/integrations/`）

| 能力 | 核心模块 | 安全与行为边界 |
|---|---|---|
| GitHub | `github-app-token.ts`、`github-app-registration.ts`、`github-connection.ts`、`github-connection-device.ts`、`infra/app-token-mint/` | 经 Unix socket 签发最小权限安装令牌；对进入 Git 命令的 ref 做本地防注入校验 |
| Composio 与连接器 | `composio.ts`、`composio-connectors.ts`、`connector-broker.ts`、`connector-url-safety.ts` | 转发外部请求前强制 SSRF 与 URL 安全检查 |
| MCP 粘贴解析与 OAuth | `mcp-paste-parser.ts`、`mcp-paste-normalize.ts`、`mcp-servers-oauth.ts`、`mcp-servers-probe.ts` | 将常见 JSON/CLI 片段解析为规范连接器并中继 OAuth |
| 密钥与申请 | `secrets.ts`、`secret-requests.ts` | 经 `secretbox.key` 加密存储，仅按步骤写权限按需领取 |
| 外部动作提案 | `apps/server/src/services/actions/action-proposals.ts`、`action-registry.ts`、`external-effects.ts`、`proposal-store.ts` | 不可逆的外部副作用必须经过显式提案确认 |

## 聊天应用（`apps/server/src/services/im/`）

- Slack（`slack.ts`）与微信（`wechat.ts`）共用一条收发流水线（`inbound.ts`、`routing.ts`、`delivery.ts`、`cards.ts`、`chunking.ts`、`formatting.ts`、`pairing.ts`、`pairing-store.ts`）。
- 未知发送方必须先完成配对审批，才能向 Coordinator 发指令。
- 卡片答复（`ask_user` 与合并确认卡）与 Web/原生端共用同一个 `answerChiefQuestion` 入口。

## 定时与 Webhook（`apps/server/src/services/schedules/`）

- 驱动 Cron 与一次性自动化（`scheduler.ts`、`scheduler-tick.ts`、`scheduler-fire.ts`、`schedule-cadence.ts`、`schedule-dispatch.ts`、`schedule-history.ts`）。
- 外部 Webhook 经由 `apps/server/src/routes/schedule-webhook.ts` 接入，每次执行留存完整历史并关联产物对话。

## 浏览器、桌面与 PTY

1. **无头浏览器（`apps/server/src/services/machines/agent-browser-computer.ts`、`browser-session.ts`、`browser-screen.ts`、`browser-vault.ts`、`apps/daemon/src/browser/`）**：每个对话独立 Chrome for Testing 配置，主人可随时查看画面并接管登录/2FA。
2. **自有 Chrome**：仅在用户明确要求时连接，配对与 Cookie 始终留在本机。
3. **桌面 CUA（`apps/server/src/services/machines/desktop-computer.ts`、`apps/daemon/src/desktop/`）**：在主人授权边界内提供结构化界面操作。
4. **交互式 PTY（`apps/server/src/services/machines/manual-shell-gateway.ts`、`apps/daemon/src/pty/pty-session-manager.ts`）**：通过 WebSocket 子协议传输终端流，生命周期由 TLA+ 模型 `docs/tla/runtime/ManualShellPtyLifecycle.tla` 护航。

## 相关决策

- [04. Runner Daemon 与工作区隔离](/zh-cn/docs/architecture/04-daemon-runners-and-workspaces/)
- [10. 安全边界、形式化验证与运维](/zh-cn/docs/architecture/10-security-verification-and-operations/)
