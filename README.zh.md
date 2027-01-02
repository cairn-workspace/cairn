<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/cairn-wordmark-dark.svg">
    <img src="docs/assets/readme/cairn-wordmark-light.svg" alt="Cairn" width="232">
  </picture>

  <p><strong>一个总管，协调你的编程 Agent。</strong></p>

  <p>
    <a href="https://cairne.org/zh-cn/"><b>官网</b></a> ·
    <a href="https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable"><b>下载</b></a> ·
    <a href="https://cairne.org/zh-cn/changelog/"><b>更新日志</b></a> ·
    <a href="./docs/getting-started.md">文档</a> ·
    <a href="./README.md">English</a>
  </p>

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-zh-dark.webp">
    <img alt="Cairn 桌面端的总管对话和右侧任务面板，分别跟进官网、出差行程、用户反馈和周报" src="docs/assets/readme/hero-zh-light.webp" width="100%">
  </picture>
</div>

把目标告诉 Cairn。**总管（Coordinator）** 会把工作分给你常用的 Agent，让它们并行处理任务。总管会记住你的决定，并把结果汇总给你。

这些 Agent 沿用你的 AI 订阅，在你自己的 **Mac、Windows 电脑或 Linux 服务器** 上运行。合并代码、对外发送消息或删除文件前，总管会请你确认。

你可以把 Cairn 看作 [Claude Projects](https://code.claude.com/docs/en/claude-projects) 的开源替代方案，自由选择 Agent、模型和运行它们的机器。

## 安装

### 让 Agent 帮你安装（推荐）

把这句话发给 Claude Code、Codex、Cursor 或 Antigravity：

```text
帮我在这台电脑上安装 Cairn：
- macOS：运行 https://cairne.org/install.sh，装完打开 Cairn.app。
- Windows：运行 https://cairne.org/install.ps1，装完启动 Cairn.exe。
```

### 终端安装

**macOS**

```sh
curl -fsSL https://cairne.org/install.sh | sh
```

**Homebrew**

```sh
brew tap cairn-workspace/tap && HOMEBREW_CASK_OPTS="--no-quarantine" brew install --cask cairn
```

**Windows**

```powershell
irm https://cairne.org/install.ps1 | iex
```

### 直接下载

从 [GitHub Releases](https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable) 下载安装包：

| 平台 | 安装包 |
|---|---|
| **macOS** | `Cairn-<version>-darwin-{arm64,x64}.dmg` |
| **Windows** | `Cairn-<version>-windows-x86_64-setup.exe`（也提供便携/更新用 `.zip`） |
| **Linux** | [自托管服务端与 Runner](#自托管服务端与-runner) |

<details>
<summary id="自托管服务端与-runner">自托管服务端与多机 Runner</summary>

前置要求：**Node.js 24**（见 `.nvmrc`）、**pnpm**、**Git**。

```sh
git clone https://github.com/cairn-workspace/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

在桌面端连接 `http://127.0.0.1:8787`（数据保存在 `~/.cairn`）。挂接其他机器作为 Runner：

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn-runner start --server http://127.0.0.1:8787
```

Linux 常驻与 Docker 部署详见 [docs/getting-started.md](./docs/getting-started.md)。

</details>

## 为什么是 Cairn

| 能力 | 实际体验 |
|---|---|
| **只跟一个助手说话** | 把手头的几件事交给总管。它为每件事安排合适的 Agent，汇总结果，把需要你决定的事带回来。 <!-- claim: one-assistant --> |
| **撤不回的事，先停下来问你** | 合并、发送、删除和改凭据，都等你点头。 <!-- claim: irreversible-approval --> |
| **你的机器，你的订阅** | 每台机器一个 Runner，每件事在自己的 git worktree 里跑；ChatGPT / Codex 订阅、Claude Code、OpenCode、Devin、Antigravity、Pi 或任意 API key 直接用。Cairn 不转售算力，代码和凭据留在你自己的机器上。 <!-- claim: own-machines --> |
| **先研究，再动手** | 动手之前，thread 先看几个强的开源项目是怎么解决的，细节自己定。 <!-- claim: research-first --> |

> **当前已上线 vs. 规划中：** 派活给多个 agent、多机 Runner 与审批门控均已可用；邮件、日程、求职这类不挂仓库的个人项目仍在计划里，尚未上线。

## 工作方式

1. **说清目标。** 在桌面端、微信或 Slack 里用自然语言交代目标。
2. **后台隔离执行。** 每件任务在在线 Runner 的独立 git worktree 里运行，不碰你正在改的分支。
3. **只把真要拍板的推给你。** 常规细节它自己定；撤不回的动作会单独停下来等你确认。
4. **纠正过一次的事，不用再说第二遍。**

## 架构

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-zh-dark.svg">
    <img alt="Cairn 架构图：客户端与接入层、控制面（apps/server）、只出站执行面（apps/daemon）与外部服务" src="docs/assets/architecture-zh-light.svg" width="643">
  </picture>
</div>

完整的模块地图、依赖方向与深入设计文档见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 三分钟跑起第一件事

1. **接入模型：** 进入 **设置 → 模型**，登录 ChatGPT、在执行机接入 Claude，或填写 API key。
2. **确认执行机：** 打开 **设置 → 执行机**，确认主机在线。
3. **选本地仓库并派单：** 点 **新建项目 → 选择仓库 → 本地文件夹**，交代一个小目标。详见[第一个任务指南](https://cairne.org/zh-cn/docs/first-task/)。

## 「等等，你们卖什么？」

目前什么都不卖。全部代码 **Apache-2.0** 开源，无付费功能阉割，无算力加价。目前没有托管云服务；以后可能会推出省心的托管版 **Cairn Cloud**，但桌面版与自托管永远免费、功能完整。

## 适合谁

**适合你，如果你：**
- 写代码或天天和代码打交道，想把调研、改代码、跑测试交出去，自己只管拍板；
- 有一台能一直开着的电脑（Mac mini、台式机、家庭服务器或 VPS），出门想远程跟进；
- 已经在付 Claude Code、ChatGPT / Codex 订阅或有 API key，希望源码和凭据留在自己的机器上。

**不太适合你，如果你想要：**
- 多人协作团队版与统一账单（看 [Amp Spaces](https://ampcode.com/docs/spaces) 或 [Multica](https://github.com/multica-ai/multica)）；
- 单纯给本地 CLI 换层图形外壳（看 [T3 Code](https://github.com/pingdotgg/t3code)）；
- 把家完全安在 Telegram / WhatsApp 里的助理（看 [OpenClaw](https://github.com/openclaw/openclaw) 或 [Hermes Agent](https://github.com/NousResearch/hermes-agent)）；
- 现在就要一个零安装、纯云端托管的服务。

## 文档

| 文档 | 内容 |
|---|---|
| [cairne.org/zh-cn/docs/intro](https://cairne.org/zh-cn/docs/intro/) | 产品定位、架构说明与常见问题 |
| [docs/getting-started.md](./docs/getting-started.md) | 启动服务端、登记机器、Docker、源码构建 |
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
| `apps/nsh/` | 原生桌面客户端（`dev.cairn.nsh`） |
| `packages/shared/` | 协议类型、契约与单源配置 `data/site-config.json`（`@cairn/shared`） |
| `site/` | 官网与文档（`https://cairne.org`，Astro + Starlight） |
| `infra/` | 部署、Docker、systemd、launchd 与 Cloudflare Worker 配置 |
| `integration/` | 跨进程集成测试 |
| `eval/` | 真实模型评测工具 |
| `scripts/` | 闸门、发布与运维脚本 |

</details>

## 社区

- 缺陷反馈与需求：[GitHub Issues](https://github.com/cairn-workspace/cairn/issues)
- 安全漏洞：请遵循 [SECURITY.md](./SECURITY.md)

Cairn 正在用它自己开发它自己：里面的 agent 领 Cairn 自己的票、开 PR。

## 致谢

Cairn 借鉴了以下我们读过源码或文档、也亲手用过的产品（未复制代码；随项目分发的依赖见下方第三方署名）：
[Raycast Agents](https://www.raycast.com)（桌面端界面参考） · [Linear](https://linear.app) · [Paseo](https://github.com/getpaseo/paseo) · [OpenClaw](https://github.com/openclaw/openclaw) · [Amp](https://ampcode.com) · [Orca](https://github.com/stablyai/orca) · [T3 Code](https://github.com/pingdotgg/t3code) · [Multica](https://github.com/multica-ai/multica) · [Claude Code](https://claude.com/product/claude-code) · [Codex](https://github.com/openai/codex) · [pi](https://github.com/badlogic/pi-mono)

## 第三方署名

- 原生桌面运行时 [nsh](https://nsh.dev)（macOS / Windows 原生外壳）
- 服务端框架 [Hono](https://hono.dev) — MIT License
- 数据库 [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) — MIT License & [Drizzle ORM](https://orm.drizzle.team) — Apache-2.0
- 执行引擎 [pi SDK](https://github.com/badlogic/pi-mono) — MIT License
- 运行时与桌面操控 [@botiverse/oar](https://github.com/botiverse/oar) & [cua-driver](https://github.com/trycua/cua) — MIT License
- Agent 与工具协议 [MCP SDK](https://modelcontextprotocol.io) & [ACP SDK](https://agentclientprotocol.com)
- 终端与浏览器自动化 [node-pty](https://github.com/microsoft/node-pty)、[xterm.js](https://xtermjs.org) 与 [Playwright](https://playwright.dev) — MIT / Apache-2.0
- 官网与文档 [Astro](https://astro.build) & [Starlight](https://starlight.astro.build) — MIT License
- 图标 [lucide](https://lucide.dev) — ISC License
- 字体 Instrument Sans / Source Serif 4 / JetBrains Mono — SIL Open Font License 1.1

## 支持

如果 Cairn 帮到了你，欢迎在 GitHub 点个 Star —— 也可以直接运行 `gh repo star cairn-workspace/cairn`。

## 许可

Apache-2.0 — 见 [LICENSE](./LICENSE)。贡献采用 DCO 签名（`Signed-off-by`），见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
