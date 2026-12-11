# Computers and the tray

The computers panel (`board/machines-panel.tsx`) and the menu-bar tray page (`/tray`, `src/tray/`). Reference shots: Amp and t3code settings.

## Entry

The computers live in the drawer's `电脑` tab (`board/machines-panel.tsx` `ComputersTab`); the sidebar footer carries no computers link. On the phone `电脑` is a tab of the bottom bar (C13) and opens the same tab; each runner's row tells its state, as on the desktop.

## Panel

The tab follows DuskBot's computer tab (principles, not values): one 16:10 screen frame for the selected runner (V37), a sheet inside the drawer sheet (`--radius-sheet`, `--sheet-edge`), its caption above (`Coordinator 的浏览器` or `<name> 的屏幕`) with the `…` menu (rename, runner settings, the manual terminal, then `添加执行机`), one control row between caption and frame, and the runner switcher under the frame: Rex rows with a 12px square mark (green fill online, outline offline with `离线 · <age>`), the current runner as the selection capsule. The tab opens on this computer's runner (the one the server matches to the page's address), else on the Coordinator's runner. Everything in the frame is about the selected runner, and every runner is treated alike, this computer's included (equal devices, ian 12-11). The control row has one height in every state (44px, 48px on touch) and holds, left to right, the `桌面`/`浏览器` switch, the runner's one-line status (who is using it, a login it waits on, `只看画面，Coordinator 照常工作`, `你在操作，Coordinator 先等着`) and `接管`/`交还`; a control that does not apply is absent and the row keeps its height. The frame is 16:10 in every state, so the runner list never moves when you switch runners or a runner's state changes (`e2e/computers-desktop-setup.spec.ts`). On whichever runner the Coordinator's browser is open, the row carries the `桌面`/`浏览器` switch (`SegmentedTabs`): `浏览器` is that browser (its tab strip and toolbar inside the 16:10 frame, the live page letterboxed under them), `桌面` is the runner's desktop as below. The switch opens on `浏览器` while the agent uses the browser (`activity.inUse`, or someone holds control) and on `桌面` otherwise; a desktop that needs a fix always opens on `桌面`, never behind the browser. Your pick holds per runner, and an entry that opens the browser (`pane=browser`) lands on its runner at `浏览器`. On `桌面` a runner whose desktop is ready shows it: watching is the default, `接管` is explicit in the control row, an asleep runner carries `唤醒` in the frame, and the frame says `正在连接` or `离线`. A runner with nothing to show draws its empty state in the frame: its OS mark, what it is (`本机`, `Coordinator 在这台执行机上运行`, else `执行机在线`) and what will show there; the frame never names another runner. The desktop stream is a backend lane: until it ships, live data yields connecting, offline or the empty state, and the live and asleep states come from the `home-c-computers` fixture. While you hold control, every press, drag and key goes to the computer; `交还` is the way out.

## Desktop setup

A runner reports its desktop in `capabilities.desktop` (BACKEND-LEAD s112/s113). When it is not ready, the frame says why and fixes it in place (`board/desktop-setup.tsx`). It shows the OS mark, one title, at most one line, and at most one action, which is the primary one. The frame keeps 16:10: the OS mark gives way to an install command or an open `详情`, the command comes before `详情`, and anything that still does not fit scrolls inside the frame. Each state clears by itself once the runner reports the change.

| `reason` | Frame |
|---|---|
| `needs-permission` (a Mac) | The missing grants (`需要允许辅助功能和屏幕录制`, or one of them), `系统设置会在 <name> 上打开`, and `打开系统设置`, which opens that pane on that Mac and toasts `已在 <name> 上打开系统设置` |
| `not-installed`, `install.auto` | `桌面尚未安装` and `安装桌面`; the button stays pending until the runner reports `installing` |
| `not-installed`, a command | `桌面尚未安装`, `在 <name> 的终端里运行这条命令`, and the command with a copy button (the composer notice's `CommandLine`) |
| `installing` | A spinner and `正在安装桌面` |
| `install-failed` | `桌面未能安装` and `重试`, or the command again with where to run it when the runner cannot install on its own; the runner's `detail` sits behind `详情` (C5) |
| `unsupported-platform` / `no-display` | One line: `这台执行机的系统不支持显示桌面` / `这台执行机没有图形界面` |

A runner that reports no `desktop` (one from before s112) takes the ready path on every runner, this computer's included. A reason this web does not know falls through to the ready path.

## Tray page (V26)

The menu bar popover (`/tray`) is operating system chrome, not a Cairn page (it must look and behave like a native tray popover). It is the one exception to V2, V3 and V5: system font at 13px, the system accent for menu highlight and switches that are on, light and dark from the system rather than the Cairn theme, and no fill of its own on macOS, where the window carries Liquid Glass or vibrancy; on Linux it sits on an opaque sheet. Its rows are menu items: 24px, the accent fill on hover and keyboard focus, arrow keys move between them, Esc closes. Research cards that serve another task (`research-before-plan`, `research-stuck`) never show; waiting rows come first, 6 rows at most; then one group per online computer that is running, queueing or strained, its heading carrying one pressure percent and level (the worse of memory pressure and CPU utilization, amber when strained; the load average never decides it) and its rows its stalled, running and queued tasks, 5 at most plus a row counting the rest; tasks on no computer follow under the in-progress heading; a usage row with today's tokens and the tightest Claude window shows once anything ran today, and reopens instantly from what it already drew, refreshing a figure older than a minute in place once the popover is on screen. Each group sits under its own heading. (Check: real Mac capture in a dispatched `desktop-mac` run.)
