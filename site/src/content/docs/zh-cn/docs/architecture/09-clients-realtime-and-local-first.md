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
- **Antigravity 额度展示与事件触发（`apps/nsh/src/lib/quota-ensure.ts`、`store/app-store/quota-ensure.ts`、`lib/tray-status.ts`、`lib/accounts.ts`）**：Settings「模型与账号」、侧栏设备钻入（`place-popover-accounts`）和 macOS `TrayPopover` 均先用缓存秒开渲染，绝不直接拉起 `agy`；统一经共享 `quota-ensure` 闸门调用 `POST /accounts/quota/ensure-fresh`：打开面板 30 秒内合并为一次请求，切回前台需有额度面板可见且距上次请求满 10 分钟，只有顶部手动刷新绕开 30s 合并（仍受服务端与 runner 冷却约束，见 [06](./06-models-accounts-and-routing.md)）。彻底移除单账号手动刷新小图标行；「额度用尽」或登录异常标签统一由标题行右侧内联胶囊 `AccountStatusTag`（`components/AccountParts.tsx`，固定 `h-4`，不占额外正文行）展示，且仅对真耗尽（`accountQuotaExhaustedNow`）或登录异常（`accountQuotaStatusTagKey`：`expired` / `needs-sign-in` / `signed-out` / `logged-out`）出现，缓存已过期的 `limited` 或仍有剩余额度的账号绝不贴「额度用尽」。侧栏钻入列表删除冗余的「已登录」/兜底「账号」副标题（`plan` 套餐改到邮箱右侧内联灰胶囊），原独立 `QuotaPending` 行并入 `QuotaSyncingBlock`。`QuotaSyncingBlock`（左侧 `Spinner` + 微光文字 `ShimmerText`（`accountParts.quotaSyncing`），右侧与次行放呼吸动画 `Skeleton` 占位条并与 `QuotaRow` 列宽对齐）作为下述共享固定高度槽位的 `syncing` 分支内容；菜单栏托盘对 Antigravity 展示未过期周窗口剩余额度（`trayStatus.weeklyLeft`），全部缓存过期则显示 `trayStatus.syncing`。
- **额度槽位固定几何与零布局偏移状态机（`apps/nsh/src/lib/accounts.ts` `accountQuotaBodyModel`、`components/AccountParts.tsx` `AccountQuotaBodyContent`）**：所有额度槽位尺寸统一来自单一数字常量源（`QUOTA_ROW_HEIGHT_PX = 18`、`QUOTA_STACK_GAP_PX = 4`、Settings Models 槽高 `QUOTA_BODY_MODELS_HEIGHT_PX = 40`、侧栏钻入槽高 `QUOTA_BODY_SIDEBAR_HEIGHT_PX = 36`）。`ModelsSection.tsx`（`account-quota-body-<id>`）与 `Sidebar.tsx`（`sidebar-account-quota-<id>`）都渲染**永不卸载的固定像素 `height` 容器**（Models 内间距 `gap-1`、侧栏无内间距），内部统一交给唯一的 `AccountQuotaBodyContent` 组件按纯函数 `accountQuotaBodyModel(account, supportsQuota, now)` 返回的互斥判别联合分支渲染，状态切换绝不卸载外层槽位。分支严格只有四类：`unsupported`（`!supportsQuota`，第 1 行 18px 放 `models.quotaUnsupported` 灰字、第 2 行 18px 占位，卡片标题下不再多出额外副标题行）、`syncing`（非登录异常且没有未过期 `quotaLines` 可见的账号，含 `unknown`、未拉过或缓存全过期的状态，渲染同样占满两行盒子的 `QuotaSyncingBlock`）、`auth`（`expired` / `needs-sign-in` / `signed-out` / `logged-out` 登录异常且无未过期窗口：第 1 行 18px 放内联 `models.actionRelogin` 文字按钮（`testID` `account-quota-relogin-<id>`，点击调 `beginAccountLogin`，**不放假转圈 spinner**），第 2 行 18px 放灰字提示 `accountParts.quotaReauthHint`）、`rows`（有未过期窗口，渲染两个 `shrink-0` 固定 18px 行）。`rows` 槽位分配固定为：`slot0` 放第一条短窗（5h），`slot1` 放 weekly 周窗（没有周窗时放第二条短窗）；当 5h 窗口自然到期过滤掉只剩 weekly 时，`slot0` 放 18px 空占位，`weekly` 进度条**锚定在第 2 行原位置**不往上跳、卡片高度不变。超出两槽的窗口（如 Antigravity 双模型组 4 窗口）不撑高槽位，完整明细（`标签: 剩余% · 倒计时`，取自 `allLines`）收进原生悬停提示 `NativeTooltip`，不加角标也不加按钮。登录异常但仍有未过期缓存窗口时仍渲染 `rows` 保留缓存条，同时标题行右侧用 `AccountStatusTag` 内联胶囊提示登录异常。`showQuotaSyncingPlaceholder` 与 `quotaLines` 的签名与原有行为保持不变，供其他调用方继续使用。**布局稳定门禁（`apps/nsh/test/assert-layout-stability.ts`、`AccountQuotaLayoutMatrix.test.tsx`）**：`assertZeroLayoutShift` 对兄弟节点与 action 按钮统一比对 `x`、`y`、`width`、`height` 四个维度（默认容差 1px），堵住「顶部 `y` 没变但自身高度长高」和「水平 `x` 漂移」盲区。`AccountQuotaLayoutMatrix.test.tsx` 验证槽位恒定高度（Models 40px、侧栏 36px）、卡片总高与下方兄弟节点几何在 9 类代表状态全部 81 对有序迁移下不变，并覆盖侧栏服务端主动推送 `machine_quota` SSE 帧驱动 `scheduleBootstrapRefresh` 更新、以及 500 错误与慢 bootstrap 请求在飞途中叠加并发 SSE 推送的场景。**明确边界**：`LimitResetRow`（兑换重置券操作行，位于 `ModelsSection` 固定槽位容器之外，仅对有可兑换重置次数的账号渲染）属于独立功能操作行，本次保持不变；`bootstrap` 或 `ensure-fresh` 返回 HTTP 500 本身不会改变槽位高度，因为 `refreshBootstrapQuiet` 失败时 `catch {}` 保留上次缓存快照；并发 bootstrap 拉取已由 `store/app-store/sessions.ts` 既有的 `bootstrapFlight` / `bootstrapAgain` 单飞循环（`refreshBootstrapQuiet` / `settleBootstrapFlight`）串行化，此处不再叠加新锁。

## 远程访问传输层

| 模式 | 入口 | 鉴权方式 |
|---|---|---|
| 本机回环 | `http://127.0.0.1:8787` | 回环同 UID 规则（`SECURITY.md`；容器 `CAIRN_REQUIRE_TOKEN=1` 时关闭） |
| Tailscale 私网 | `tailscale serve` / 私有 Unix socket | `Tailscale-User-Login` + `tailscale whois` + CSRF 校验 |
| 零局域网 WebRTC | `apps/server/src/routes/remote.ts` | HMAC 信令房间 + DTLS DataChannel 端到端加密 |
| 反向代理 HTTPS | `infra/compose/Caddyfile` | 主人密码会话、一次性配对码或 Bearer Token |

## 相关决策

- [01. 系统全景与部署拓扑](/zh-cn/docs/architecture/01-system-overview/)
