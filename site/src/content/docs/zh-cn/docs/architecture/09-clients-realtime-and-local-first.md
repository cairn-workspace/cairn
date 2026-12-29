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
- **豆包网页额度未就绪与扫码交互（`components/AccountParts.tsx`、`components/ModelsSection.tsx`）**：豆包账号无实时窗口时绝不因缺少 `quotaSync` 无限转圈——仅 `quotaSync.refreshing === true` 进入 `syncing` 骨架；`lastError === "auth"` 或未同步非刷新态进入 `notice`（`noticeKind: "webAuth"`，`accountParts.quotaWebAuth` 文案 + 右侧内联文字按钮 `account-quota-web-login-<id>` `accountParts.quotaWebAction`「扫码同步」，所有豆包 `notice` 态均保留该入口）。点击调 `beginDoubaoWebQuotaSync`（`mode: "web_quota"`）复用共享 `AccountLoginSheet` 内嵌显示 `qr` PNG 二维码（不跳转外部浏览器），关闭弹窗经 `stopAccountLogin` 调取消接口。`AccountLoginSheet` 在 `mode === "web_quota"` 下显示专属标题 `accountLogin.webQuotaTitle`（`同步{provider}网页额度`）和抖音扫码提示 `accountLogin.state.webQuotaScan`（与上游官方要求一致），并隐藏备注名称输入框（`account-login-label`）。模型列表 `sources()` 对已有已连接豆包账号的非 runnable 豆包目录组仍保留分组展示，模型行带「不可用」标签并禁用测试按钮，不再误报「还没有可用的模型」；当豆包来源 `offers` 为空时改显 `models.doubaoModelsNeedQuota` 说明与 `models-doubao-empty-scan` 扫码按钮。
- **按 Schema 预留语义槽位与零布局偏移状态机（`apps/nsh/src/lib/accounts.ts` `accountQuotaBodyModel` / `accountQuotaSlotCount` / `accountQuotaBodyHeightPx`、`components/AccountParts.tsx` `AccountQuotaBodyContent`）**：槽位数量和槽位位置由**该 Provider 的额度结构（quota schema）**纯函数决定，绝不取决于运行时返回数组的长度、顺序或过期过滤结果（由抽屉原理，Antigravity 的 4 个独立窗口事实无法无损塞进 2 个窗口槽，因此废弃早期「固定 2 窗口槽」方案，改为按 Schema 固定语义槽）。Antigravity 账号（通过 `vendor === "antigravity"` 或窗口池标签 `gemini` / `3p` 识别，其中 `3p` 是 Claude 与 GPT 共享额度池）**永远固定 4 个规范语义槽**：槽 0 `Gemini` 5h、槽 1 `Gemini` 每周、槽 2 `Claude/GPT` 5h、槽 3 `Claude/GPT` 每周；CodeBuddy（`vendor === "codebuddy"`）按单一积分池结构只保留 **1 个周期额度槽**（`usesSingleCycleSlotSchema`，`accountQuotaSlotCount` 恒为 1），绝不画假的「每周 —」占位行。其他单池 Provider（Claude Code、Codex 等）**固定 2 个语义槽**（短窗、周窗）。非双池豆包账号直接渲染实时网页窗口（最多 `DOUBAO_MAX_QUOTA_ROWS = 4` 行，空数据时 1 行紧凑高度），`accountQuotaSlotCount` 与 `accountQuotaBodyModel` 数量一致，保证外层像素容器零偏移。行高统一 `QUOTA_ROW_HEIGHT_PX = 18`：Settings Models 内间距 `QUOTA_STACK_GAP_PX = 4`（`accountQuotaBodyHeightPx(N, 4)`：Antigravity 恒 84px、单池恒 40px），侧栏钻入无内间距（`accountQuotaBodyHeightPx(N, 0)`：Antigravity 恒 72px、单池恒 36px）；`ModelsSection.tsx`（`account-quota-body-<id>`）与 `Sidebar.tsx`（`sidebar-account-quota-<id>`）的外层容器都用 `accountQuotaBodyHeightPx(accountQuotaSlotCount(account, vendor), gap)` 计算显式像素 `height` 且永不卸载。`accountQuotaBodyModel` 的四个互斥分支全部在同一 `slotCount` 行盒子内填满行数：`unsupported`（第 1 行 `models.quotaUnsupported` 文案 + 其余空行）、`syncing`（非登录异常且无未过期窗口，`QuotaSyncingBlock` 按 `rows = slotCount` 渲染同样行数的骨架行）、`auth`（`expired`/`needs-sign-in`/`signed-out`/`logged-out` 且无未过期窗口：第 1 行 `models.actionRelogin` 文字按钮（`testID` `account-quota-relogin-<id>`，调 `beginAccountLogin`，无假转圈）、第 2 行 `accountParts.quotaReauthHint`、其余空行补齐）、`rows`（渲染 `slots` 列表）。双池 `rows` 的分配采用确定性多轮填充：第一轮按 `(pool, period)` 身份精确匹配（5h 槽可兜底同池其他周期窗口）并统一盖上**规范标签**（如 `Gemini · 5 小时`），保证「实时行」与「占位行」标签文字完全一致；第二轮把缺少池标签的存活窗口按稳定 id 排序填进尚未占用的同周期槽，**绝不因元数据缺失把存活窗口藏进悬停提示**。过期或缺失的窗口只在**自己的槽位**渲染同几何占位行（标签不变、浅灰空轨道、灰字 `—` 而不是误导性的 `0%` 用尽读数），其余周窗与另一池进度条原地不动。`rows` 子节点以**语义槽下标为 key**（绝不以窗口 id 为 key），数据变化原地更新不卸载重挂。`QuotaRow` 与 `QuotaPlaceholderRow` 统一采用左侧不收缩标签（`shrink-0` 完整显示无省略号）+ 右侧 `ml-auto` 固定宽右对齐组合（`barWidth` 进度轨道 + `w-[46px]` 等宽数字百分比 + `w-[58px]` 倒计时），不依赖硬编码标签像素宽也能保证所有行数值列像素对齐。`allLines` 仅作为悬停 `NativeTooltip` 的补充明细，绝不再充当某窗口唯一可见的位置。`showQuotaSyncingPlaceholder` 与 `quotaLines` 签名与既有行为保持不变。**布局稳定验证（`apps/nsh/test/assert-layout-stability.ts`、`AccountQuotaLayoutMatrix.test.tsx`、`AccountQuotaPoolVisibility.test.tsx`）**：`assertZeroLayoutShift` 对兄弟节点与 action 按钮统一比对 `x`、`y`、`width`、`height` 四维（默认容差 1px）。`AccountQuotaLayoutMatrix.test.tsx` 验证 Schema 恒定槽高、卡片总高与下方兄弟节点在 9 类代表状态全部 81 对有序迁移、侧栏 `machine_quota` SSE 推送、500 错误与慢 bootstrap 在飞叠加并发 SSE 场景下零偏移。`AccountQuotaPoolVisibility.test.tsx` 在真机 AppKit 上逐槽断言乱序 4 窗口、双 5h 同时到期、非对称池子集、侧栏 SSE 更新的标签/数值映射与零横向溢出。**明确边界**：`LimitResetRow`（兑换重置券操作行，位于固定额度槽容器之外，仅对有可兑换重置次数的账号渲染）属于独立功能操作行保持不变；`bootstrap` 或 `ensure-fresh` 返回 HTTP 500 本身不改变槽位高度（`refreshBootstrapQuiet` 失败时 `catch {}` 保留上次缓存快照）；并发 bootstrap 拉取已由 `store/app-store/sessions.ts` 既有 `bootstrapFlight` / `bootstrapAgain` 单飞循环串行化，此处不再叠加新锁。

## 远程访问传输层

| 模式 | 入口 | 鉴权方式 |
|---|---|---|
| 本机回环 | `http://127.0.0.1:8787` | 回环同 UID 规则（`SECURITY.md`；容器 `CAIRN_REQUIRE_TOKEN=1` 时关闭） |
| Tailscale 私网 | `tailscale serve` / 私有 Unix socket | `Tailscale-User-Login` + `tailscale whois` + CSRF 校验 |
| 零局域网 WebRTC | `apps/server/src/routes/remote.ts` | HMAC 信令房间 + DTLS DataChannel 端到端加密 |
| 反向代理 HTTPS | `infra/compose/Caddyfile` | 主人密码会话、一次性配对码或 Bearer Token |

## 相关决策

- [01. 系统全景与部署拓扑](/zh-cn/docs/architecture/01-system-overview/)
