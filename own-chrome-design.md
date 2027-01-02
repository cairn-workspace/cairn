# 我的 Chrome 与桌面控制：按机器的能力模型（设计草案）

日期：2027-01-02 · 状态：待老板确认，代码未改

## 目标

- **桌面控制**：每台执行机默认安装、默认开启；辅助功能与屏幕录制按机器授权。
- **我的 Chrome**：按机器 opt-in，默认只有本机开启；多台机器可以都开，但不要求每台都开。
- **自带浏览器**：留下给跑测试用（agent-browser 驱动 Chrome for Testing，也能驱动 Playwright 装的那类浏览器），不再当作用户浏览入口。
- **不再走 Browser MCP**：不装第三方扩展、不装第三方守护进程、不实现它的协议。

## 现状（要改掉的）

| 能力 | 现在实际怎么工作 | 问题 |
|---|---|---|
| 桌面控制 | 能力按机器上报（`capabilities.desktop`、`machineTools`），调用在那台机器上执行 | 前端只画本机一张卡（`apps/nsh/src/ui/cua-permissions-card.tsx` 用 `selfMachineId()`），其它执行机看不到 |
| 我的 Chrome | 一个全局布尔：本机或任一在线机器上报 `ownBrowser` 就在设置里显示一行（`apps/nsh/src/lib/local-capabilities.ts`） | 应该是按机器的开关；`user_computer_browser` 只有 `commands` 参数，没有机器参数 |
| 自带浏览器 | 按机器：每台 runner 自己下载 Chrome for Testing，会话 `cairn-<hash>` | 前端入口是右侧面板「浏览器」标签 + 设备详情按钮，用途写的是"浏览网页" |
| 设置里的「浏览器控制 · Browser MCP」 | 指向商店扩展；runner 侧上报与执行代码 12-11 已删 | 死界面，永远显示「待连接」 |

## 模型

| 能力 | 默认 | 装在哪 | 前端入口 | agent 工具 |
|---|---|---|---|---|
| 桌面控制 | 每台执行机默认开 | 每台 runner 自带 CUA driver；权限按机器授权 | 设备详情里的「桌面控制」卡片，**每台设备都有** | 现有 CUA 工具，按机器路由 |
| 我的 Chrome | 按机器开关，默认只有本机开 | 不装任何东西；agent-browser 通过 CDP 连那台机器上正在跑的 Chrome | 设备详情里的「我的 Chrome」卡片（开关 + 状态）；设置顶部一行汇总「已开启的机器」 | `user_computer_browser` 加 `machine` 参数，默认本机 |
| 自带浏览器 | 每台执行机都有 | 每台 runner 自己下载 Chrome for Testing | 设备详情里的「测试浏览器」入口；右侧面板标签只对有会话的机器出现 | `browser_navigate` / `browser_snapshot` / `browser_act`（按机器） |

## 我的 Chrome 怎么连（已实测，2027-01-02，本机 Chrome 159）

- 走 agent-browser 的 CDP 附加：`--cdp <port>`，端口由 runner 自己发现；`--auto-connect` 作为备选。
- 实测结果：
  - `--cdp 9222` **直接连上真实 Chrome**（读到全部真实标签页），不需要扩展、不需要守护进程、没有弹授权框、不需要完全磁盘访问权限。
  - `--auto-connect` 失败（`No running Chrome instance found`）：它要读默认 profile 里的 `DevToolsActivePort`，macOS TCC 拒绝（`Operation not permitted`）。所以 runner 要么自己发现端口（`lsof` / 端口探测）后用 `--cdp`，要么需要完全磁盘访问权限。
  - 那台机器的 Chrome 要开着远程调试（`chrome://inspect/#remote-debugging`）；`GET /json/version` 在新模型下返回 404，但附加仍然成功。
- 工具面复用现有的 `browser_navigate` / `browser_snapshot` / `browser_act`，不再用 Browser MCP 的命令脚本行。

## 状态机（每台机器一份）

| 状态 | 卡片显示 | agent 调用 |
|---|---|---|
| 关（默认，非本机） | 开关关 + 一句"这台机器不需要操控我的 Chrome" | 工具不带这台机器，或拒绝 |
| 开但没连上 | Chrome 没开 / 没开远程调试 / 端口没发现，给一句可执行的提示 | 什么都不执行，返回引导 |
| 已连接 | "已连接 · agent 管理 N 个标签页" | 正常执行 |
| 你在用 / 已暂停 | "你正在用，agent 先等着" | 拒绝并说明（复用 `owner_holds_control` 语义） |

## agent 侧

- `user_computer_browser` 加 `machine` 参数（默认本机）；server 按机器路由到那台 runner。
- 动作审批：提交表单、购买、删除、发帖前必须问人。
- 安全边界（CDP 附加模式的限制，已核对 agent-browser 文档）：
  - `--allowed-domains` 在 CDP / auto-connect 下被拒绝 → 域名白名单用不上，只能靠审批。
  - `--profile`、`--state`、`--restore` 在附加模式下被忽略或拒绝 → 不能回放登录态。
  - 用 `--pin-tab` 绑住 agent 自己的标签页；你关掉那个标签页就失败，不换页。
  - 后台标签会被 Chrome 节流（定时器约 1 次/秒），需要 `tab keep live`。

## 不做

- 不装、不捆绑、不实现 Browser MCP；设置里那一行删除。
- 不加谷歌搜索接入（前端地址栏现在也只接受网址）。
- 不做扩展商店引导卡。

## 待验证

- macOS 上 Cairn 是否需要完全磁盘访问权限（取决于端口发现走哪条路）。
- 远程执行机（Linux）上的 Chrome 远程调试怎么开、端口怎么发现。
- 多台机器同时开启时，agent 选机器的规则（参数指定 > 本机 > 最近使用）。
- 实时画面（`stream enable`）在附加会话上是否可用。

## 分期

1. 前端按模型改（先看原型，再动 `apps/nsh`）。
2. runner：发现端口、按机器上报 `ownBrowser`、在 machine tools 里加"我的 Chrome"工具。
3. server：工具带机器参数、动作审批、按机器路由。
4. 文档（`docs/architecture/08-*.md`）与回归测试。
