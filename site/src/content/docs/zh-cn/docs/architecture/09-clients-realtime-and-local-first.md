---
title: "09. 客户端、实时同步与本地优先"
description: "Web SPA 与原生 Rust/TSX 客户端共用启动快照 + SSE 失效协议，覆盖 Tailscale/WebRTC 远程访问与主机迁移。"
---

Cairn 提供原生 Rust + TSX 桌面端（`apps/nsh`），遵循「启动快照 + 实时失效」模式。

## 快照与实时失效时序

```mermaid
sequenceDiagram
  participant U as 客户端 (apps/nsh)
  participant S as 控制面 (apps/server)
  participant E as TeamStreamHub (events.ts)

  U->>S: GET /api/bootstrap (获取初始快照)
  S-->>U: 返回项目、任务、执行机、模型与鉴权状态
  U->>S: 使用短期 ticket 建立 SSE / WS 连接
  S->>E: 订阅团队事件流
  E-->>U: 推送轻量失效通知与流式增量
  U->>S: 精准重拉受影响查询或追加记录流
```

- **状态归属**：服务端响应是真源，`app-store` 信号维护客户端状态，URL / 深链表达可分享导航。
- **零直连执行机**：浏览器与原生端均通过 `apps/server` 路由（`apps/server/src/routes/bootstrap.ts`、`conversations.ts`、`todos.ts`、`oar-streams.ts`、`preview.ts`、`remote.ts`）访问设备与任务。

## Web 客户端（已退役）

旧 React SPA 与 Tauri 壳已退役，统一由 `apps/nsh` 承载。

## 原生客户端（`apps/nsh`）

- **技术栈**：Rust 宿主（`apps/nsh/native`）叠加响应式 TSX 视图（`apps/nsh/App.tsx`、`apps/nsh/src/api/`、`apps/nsh/src/lib/`、`apps/nsh/src/store/`）。
- **本机模式（`apps/nsh/src/api/this-computer.ts`）**：按 `runsTasksHere` 启停本机内嵌服务端或本机执行机，退出/登出自动回收。
- **主机迁移（`apps/server/src/services/system/host-migration.ts`、`apps/nsh/src/lib/machine-handoff.ts`）**：支持从本机开局平滑迁移到常驻服务器。
- **后台自动更新（`apps/nsh/src/lib/app-update.ts`、`apps/nsh/src/store/app-store.ts`）**：后台静默下载并在退出时安装；UI 层严禁直接引用 `nsh/updater`。
- **离线缓存与深链**：`apps/nsh/src/lib/offline-cache.ts`、`live-link.ts`、`deep-link.ts` 与语音输入 `voice-input.ts`。
- **Antigravity 额度展示与事件触发（`apps/nsh/src/lib/quota-ensure.ts`、`store/app-store/quota-ensure.ts`、`lib/tray-status.ts`、`lib/accounts.ts`）**：Settings「模型与账号」、侧栏设备钻入（`place-popover-accounts`）和 macOS `TrayPopover` 均先用缓存秒开渲染，绝不直接拉起 `agy`；统一经共享 `quota-ensure` 闸门调用 `POST /accounts/quota/ensure-fresh`：打开面板 30 秒内合并为一次请求，切回前台需有额度面板可见且距上次请求满 10 分钟，只有顶部手动刷新绕开 30s 合并（仍受服务端与 runner 冷却约束，见 [06](./06-models-accounts-and-routing.md)）。彻底移除单账号手动刷新小图标行；「额度用尽」或登录异常标签统一由标题行右侧内联胶囊 `AccountStatusTag`（`components/AccountParts.tsx`，固定 `h-4`，不占额外正文行）展示，且仅对真耗尽（`accountQuotaExhaustedNow`）或登录异常（`accountQuotaStatusTagKey`：`expired` / `needs-sign-in` / `signed-out` / `logged-out`）出现，缓存已过期的 `limited` 或仍有剩余额度的账号绝不贴「额度用尽」。侧栏钻入列表删除冗余的「已登录」/兜底「账号」副标题（`plan` 套餐改到邮箱右侧内联灰胶囊），原独立 `QuotaPending` 行并入 `QuotaSyncingBlock`。当没有未过期 `quotaLines` 可展示且 `showQuotaSyncingPlaceholder` 为真（缓存窗口 `resetsAt` 均已过期、不含无 `resetsAt` 或 `ms <= 0` 哨兵，或 `signed-in` 账号尚未拉到首次额度；不支持额度的服务商或登录异常状态除外）时，Models 与侧栏渲染固定两行的 `QuotaSyncingBlock` loading 骨架块：左侧 `Spinner` + 微光文字 `ShimmerText`（`accountParts.quotaSyncing`），右侧与次行放呼吸动画 `Skeleton` 占位条并与 `QuotaRow` 列宽对齐，总高度严格等于两行堆叠的 `QuotaRow`（Models 含 `gap-1`、侧栏无间距），使「同步中 ↔ 已加载 ↔ 额度用尽」原地替换、不推移下方卡片（用 `test/assert-layout-stability.ts` 的 `assertStableAcrossTransition` 断言 1px 内零位移）。不支持额度的服务商保留单行 `models.quotaUnsupported` 灰字；菜单栏托盘对 Antigravity 展示未过期周窗口剩余额度（`trayStatus.weeklyLeft`），全部缓存过期则显示 `trayStatus.syncing`。

## 远程访问传输层

| 模式 | 入口 | 鉴权方式 |
|---|---|---|
| 本机回环 | `http://127.0.0.1:8787` | 回环同 UID 规则（`SECURITY.md`；容器 `CAIRN_REQUIRE_TOKEN=1` 时关闭） |
| Tailscale 私网 | `tailscale serve` / 私有 Unix socket | `Tailscale-User-Login` + `tailscale whois` + CSRF 校验 |
| 零局域网 WebRTC | `apps/server/src/routes/remote.ts` | HMAC 信令房间 + DTLS DataChannel 端到端加密 |
| 反向代理 HTTPS | `infra/compose/Caddyfile` | 主人密码会话、一次性配对码或 Bearer Token |

## 相关决策

- [01. 系统全景与部署拓扑](/zh-cn/docs/architecture/01-system-overview/)
