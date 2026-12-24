<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/cairn-wordmark-dark.svg">
    <img src="docs/assets/readme/cairn-wordmark-light.svg" alt="Cairn" height="64">
  </picture>

  <p><b>一个桌面工作台，调度你自己的电脑和订阅里的所有编程 Agent。</b></p>
  <p>Apache-2.0 开源 · 复利记忆 · 独立 git worktree · 不可逆操作必问你拍板</p>

  <p>
    <a href="https://cairne.org/zh-cn/"><b>官网</b></a> ·
    <a href="https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview"><b>下载桌面版</b></a> ·
    <a href="./docs/getting-started.md">文档</a> ·
    <a href="https://github.com/cairn-workspace/cairn/discussions">讨论区</a> ·
    <a href="./README.md">English</a> | <b>简体中文</b>
  </p>

  <p>
    <a href="https://github.com/cairn-workspace/cairn/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/cairn-workspace/cairn/ci.yml?branch=main&style=flat-square&label=CI"></a>
    <a href="https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview"><img alt="Release" src="https://img.shields.io/github/v/release/cairn-workspace/cairn?include_prereleases&style=flat-square&label=desktop&color=1f2937"></a>
    <a href="./LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-173a2f?style=flat-square"></a>
    <img alt="Platforms" src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-self--hosted-173a2f?style=flat-square">
  </p>

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-zh-dark.webp">
    <img alt="Cairn macOS 桌面应用界面：Coordinator 对话、并行任务与右侧详情抽屉" src="docs/assets/readme/hero-zh-light.webp" width="100%">
  </picture>
</div>

<br>

Cairn 让你把已有的电脑（Mac、Windows 或 Linux 服务器）和已有的 AI 订阅连成一个个人工作台。你只需要跟一个 **Coordinator** 说清目标；它在后台拆成独立任务、在隔离的 git worktree 里查先例并写代码、记住你纠正过的规则，只在需要你拍板或撤不回的动作前停下来问你。

## 为什么是 Cairn

| 能力 | 实际体验 |
|---|---|
| **记住你纠正过的事** | 值得留下的纠正会变成记忆，之后相关的时候会被带回来；失败那一轮的教训会写进下一次重试。 <!-- claim: memory --> |
| **同一个错再犯，就加一道检查** | 同一个错第二次出现时，agent 会指回那条规则，提议建一个仓库检查任务。你不点头，它不会自己装。 <!-- claim: repeat-check --> |
| **先研究，再动手** | 动手之前，thread 先看几个强的开源项目是怎么解决的，细节自己定。 <!-- claim: research-first --> |
| **你的机器，你的订阅** | 每台机器一个 Runner，每件事在自己的 git worktree 里跑；ChatGPT / Codex 订阅、Claude Code、OpenCode、Devin、Antigravity、Pi 或任意 API key 直接用。Cairn 不转售算力，代码和凭据留在你自己的机器上。 <!-- claim: own-machines --> |
| **撤不回的事，先停下来问你** | 合并、发送、删除和改凭据，都等你点头。 <!-- claim: irreversible-approval --> |

> **当前已上线 vs. 规划中：** 记忆沉淀、重复犯错检查提议、失败重试教训、多机 Runner 与审批门控均已可用；邮件、日程、求职这类不挂仓库的个人项目仍在计划里，尚未上线。

## 工作方式

1. **说清目标。** 在电脑或手机（Tailscale、微信、Slack）里用自然语言交代要什么、做到什么算好。
2. **后台隔离执行。** 每件任务在在线 Runner 的独立 git worktree 里运行，不碰你正在改的分支；改代码前先查成熟开源实现。
3. **只把真要拍板的推给你。** 常规细节它自己定；撤不回的动作或关键方向会带选项、证据和推荐单独问你。

| 信号 | Cairn 怎么处理 |
|---|---|
| **纠正一次** | 写入记忆，下次碰到相关工作自动召回 |
| **同一错纠正第二次** | 指回原规则并提议新增仓库检查任务（等你点头才安装） |
| **某一轮失败** | 把失败教训自动带入下次重试上下文 |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/work-zh-dark.webp">
    <img alt="干活中的 thread：搜到导出实现、读了开源项目、改代码并跑测试" src="docs/assets/readme/work-zh-light.webp" width="380">
  </picture>
</p>

## 快速开始

### 让 Agent 帮你安装（最快）

把下面这句话直接发给 Claude Code、Codex、Cursor 或 Antigravity：

```text
请帮我在这台电脑上安装 Cairn（如需可先检查脚本内容）：
- macOS：运行 https://cairne.org/install.sh，装完后打开 Cairn.app 并确认启动正常。
- Windows（PowerShell）：运行 https://cairne.org/install.ps1，装完后从开始菜单启动 Cairn.exe 并确认打开正常。
```

### 一行命令安装

**macOS（免「无法验证开发者」弹窗）：**

```sh
curl -fsSL https://cairne.org/install.sh | sh
```

脚本会自动读取 `latest.json` 下载最新 macOS 预览包、校验 SHA-256、安装 `Cairn.app` 到 `/Applications`、清除隔离标记（`xattr -cr`）并按需做本地 ad-hoc 签名，装完可直接双击打开。

**macOS（Homebrew Tap，每 6 小时自动与 `nsh-preview` 同步）：**

```sh
brew tap cairn-workspace/tap && HOMEBREW_CASK_OPTS="--no-quarantine" brew install --cask cairn
```

**Windows（PowerShell 5.1+ / 7+）：**

```powershell
irm https://cairne.org/install.ps1 | iex
```

脚本会自动读取 `latest.json`、校验 `windows-x86_64` 压缩包的 SHA-256、解压到 `%LOCALAPPDATA%\Cairn`、创建开始菜单快捷方式（加 `-CreateDesktopShortcut` 可同时创建桌面快捷方式），并打印启动指引。

### 直接下载安装包（DMG / Windows ZIP）

从 [GitHub Releases (`nsh-preview`)](https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview) 下载最新预览版：

| 平台 | 安装包 | 说明 |
|---|---|---|
| **macOS（Apple Silicon / Intel）** | `Cairn-<version>-darwin-{arm64,x64}.dmg` | 内置服务端、Runner 与本机自动登录。暂未公证，若首次打开被拦截，可执行 `xattr -cr /Applications/Cairn.app` 或前往 **系统设置 → 隐私与安全性 → 仍要打开**。 |
| **Windows（x64）** | `Cairn-<version>-windows-x86_64.zip` | 解压后运行 Cairn。内置服务端、Runner 与本机自动登录，支持原地自动更新。 |
| **Linux** | [从源码或 Docker 自托管](#自托管服务端与多机-runner) | 用 Docker 或 Node.js 24、pnpm 与 Git 部署。 |

内置 Runner 自带 **pi**，用 ChatGPT 订阅或 API key 无需另装 pi / Codex CLI；Claude Code、Devin 等运行时可在 **设置 → 模型** 中按需接入。

### 自托管服务端与多机 Runner

前置要求：**Node.js 24**（见 `.nvmrc`）、**pnpm**、**Git**。

```sh
git clone https://github.com/cairn-workspace/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

在 Mac 或 Windows 的 Cairn App 里连接 **<http://127.0.0.1:8787>**（数据保存在 `~/.cairn`）。要挂接其他 Mac、台式机或 Linux 服务器作为 Runner：

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn-runner start --server http://127.0.0.1:8787
```

在打开着 Cairn 的浏览器里访问输出的配对链接即可批准上线。Linux 上 `cairn-runner start` 会在注销与重启后自动拉起（详见[上手指南](./docs/getting-started.md#keep-the-daemon-running-on-linux)）。

### 三分钟跑起第一件事

1. **接入模型：** 进入 **设置 → 模型**，可用浏览器设备码登录 ChatGPT 订阅、在执行机上添加 Claude 账号，或添加任意 API key / 兼容端点。
2. **确认执行机：** 打开 **设置 → 执行机**，确认本机或远程主机显示在线（桌面版会自动启动并批准内置执行机）。
3. **选本地仓库并派单：** 点 **新建项目 → 选择仓库 → 本地文件夹**（无需连接 GitHub），交代一个小目标。完成后保留在任务分支，等你确认才合并。详见[第一个任务指南](https://cairne.org/zh-cn/docs/first-task/)。

## 架构一览

```text
  macOS / Windows / 浏览器 / 手机（Tailscale、微信、Slack）
                              │
                ┌─────────────▼─────────────┐
                │   控制平面（Server）       │   apps/server · Hono + SSE + SQLite
                │   Coordinator · 任务 ·     │
                │   记忆 · 审批门控          │
                └──────┬─────────────┬──────┘
                       │ 主动出站     │ 主动出站
         ┌─────────────▼──┐       ┌──▼──────────────┐
         │ Runner: Mac    │       │ Runner: Linux   │   apps/daemon · git worktrees
         │ Claude / Codex │       │ OpenCode / Pi / │   托管运行时与本地工具
         │ Antigravity    │       │ Devin / ACP     │
         └────────────────┘       └─────────────────┘
```

## 「等等，你们卖什么？」

目前什么都不卖。全部代码 **Apache-2.0** 开源，无付费功能阉割，无算力加价。目前没有托管云服务；以后可能会推出省心的托管版 **Cairn Cloud**，但桌面版与自托管永远免费、功能完整。

## 适合谁

**适合你，如果你：**
- 写代码或天天和代码打交道，想把调研、改代码、跑测试交出去，自己只管拍板；
- 有一台能一直开着的电脑（Mac mini、台式机、家庭服务器或 VPS），出门想用手机跟进；
- 已经在付 Claude Code、ChatGPT / Codex 订阅或有 API key，不想再买一份云算力；
- 希望源码、凭据和历史记录都留在自己的机器上。

**不太适合你，如果你想要：**
- 供多人协作的团队版，带共享频道、角色权限与统一账单（看 [Amp Spaces](https://ampcode.com/docs/spaces) 或 [Multica](https://github.com/multica-ai/multica)）；
- 单纯给本地 CLI 换层图形外壳、自己全程盯着敲每一步（看 [T3 Code](https://github.com/pingdotgg/t3code)）；
- 把家完全安在 Telegram / WhatsApp 聊天软件里的助理（看 [OpenClaw](https://github.com/openclaw/openclaw) 或 [Hermes Agent](https://github.com/NousResearch/hermes-agent)）；
- 现在就要一个零安装、纯云端托管的服务。

## 文档

| 文档 | 内容 |
|---|---|
| [cairne.org/zh-cn/docs/intro](https://cairne.org/zh-cn/docs/intro/) | 产品定位、架构说明与常见问题 |
| [docs/getting-started.md](./docs/getting-started.md) | 启动服务端、登记机器、Docker、公网部署、源码构建 |
| [docs/configuration.md](./docs/configuration.md) | 全部服务端与 daemon 环境变量 |
| [docs/deploy/tailscale-mobile.md](./docs/deploy/tailscale-mobile.md) | 用 Tailscale 从手机私网访问 |
| [docs/privacy.md](./docs/privacy.md) | 本地数据存储与外部调用边界 |
| [CONTEXT.md](./CONTEXT.md) | 领域模型与术语表 |
| [eval/README.md](./eval/README.md) | 自用验收评测 |

<details>
<summary>仓库结构</summary>

| 路径 | 内容 |
|---|---|
| `apps/server/` | 控制平面：Hono REST + SSE + SQLite（`@xiechimon/cairn`） |
| `apps/daemon/` | 执行机 daemon（`@xiechimon/cairn-cli`） |
| `apps/nsh/` | 原生桌面客户端（Mac 为主，Windows 照常发包） |
| `packages/shared/` | 协议类型、契约与单源配置 `data/site-config.json`（`@cairn/shared`） |
| `site/` | 官网与文档（`https://cairne.org`，Astro + Starlight） |
| `infra/` | 部署、Docker、systemd、launchd 与 Cloudflare Worker 配置 |
| `integration/` | 跨进程集成测试 |
| `eval/` | 真实模型评测工具 |
| `scripts/` | 闸门、发布与运维脚本 |

</details>

## 社区

- 提问与展示：[GitHub Discussions](https://github.com/cairn-workspace/cairn/discussions)
- 缺陷反馈与需求：[GitHub Issues](https://github.com/cairn-workspace/cairn/issues)
- 安全漏洞：请遵循 [SECURITY.md](./SECURITY.md)（勿在公开 Issue 提交）

Cairn 正在用它自己开发它自己：里面的 agent 领 Cairn 自己的票、开 PR。

## 致谢

Cairn 借鉴了以下我们读过源码或文档、也亲手用过的产品（未复制代码；随项目分发的素材见下方第三方署名）：
[Raycast Agents](https://www.raycast.com)（桌面端界面设计参考） · [Amp](https://ampcode.com) · [Paseo](https://github.com/getpaseo/paseo) · [Orca](https://github.com/stablyai/orca) · [T3 Code](https://github.com/pingdotgg/t3code) · [Multica](https://github.com/multica-ai/multica) · [todos.dev](https://todos.dev) · [Claude Code](https://claude.com/product/claude-code) · [Codex](https://github.com/openai/codex) · [pi](https://github.com/badlogic/pi-mono)

## 第三方署名

- 头像字体 [Lorelei](https://www.figma.com/community/file/1198749693280469639) — © Lisa Wischofsky, CC0 1.0
- 字体 Instrument Sans / Source Serif 4 / JetBrains Mono — SIL Open Font License 1.1
- 图标 [lucide](https://lucide.dev) — ISC License
- emoji 策展数据 [gitmoji](https://gitmoji.dev) — MIT License
- 执行引擎 [pi SDK](https://github.com/badlogic/pi-mono) — MIT License

## 许可

Apache-2.0 — 见 [LICENSE](./LICENSE)。贡献采用 DCO 签名（`Signed-off-by`），见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
