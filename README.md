<div align="center">
  <img src="apps/nsh/assets/icon.png" alt="Cairn" width="84" height="84">
  <h1>Cairn</h1>

  <p><b>One desktop workspace for all your coding agents — on your own machines and subscriptions.</b></p>
  <p>Open-source (Apache-2.0) personal agent workspace with compounding memory, isolated git worktrees, and approval gates.</p>

  <p>
    <a href="https://cairne.org"><b>Website</b></a> ·
    <a href="https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview"><b>Download</b></a> ·
    <a href="https://github.com/cairn-workspace/cairn/releases"><b>Changelog</b></a> ·
    <a href="./docs/getting-started.md">Docs</a> ·
    <a href="https://github.com/cairn-workspace/cairn/discussions">Discussions</a> ·
    <b>English</b> | <a href="./README.zh.md">简体中文</a>
  </p>

  <p>
    <a href="https://github.com/cairn-workspace/cairn/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/cairn-workspace/cairn/ci.yml?branch=main&style=flat-square&label=CI"></a>
    <a href="https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview"><img alt="Release" src="https://img.shields.io/github/v/release/cairn-workspace/cairn?include_prereleases&style=flat-square&label=desktop&color=1f2937"></a>
    <a href="./LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-173a2f?style=flat-square"></a>
    <img alt="Platforms" src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-self--hosted-173a2f?style=flat-square">
  </p>

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-en-dark.webp">
    <img alt="Cairn desktop app showing Coordinator chat, active tasks, and the right-hand details drawer on macOS" src="docs/assets/readme/hero-en-light.webp" width="100%">
  </picture>
</div>

<br>

Cairn coordinates your coding agents across the hardware and AI subscriptions you already own. You talk to one **Coordinator**; it delegates work into isolated task threads, runs on your **Mac, Windows PC, or Linux server**, remembers what you correct, and stops to ask before anything irreversible.

## Install

### Let Your Agent Install It (Recommended)

Paste this into Claude Code, Codex, Cursor, or Antigravity:

```text
Install Cairn on this computer:
- macOS: run https://cairne.org/install.sh, then open Cairn.app.
- Windows: run https://cairne.org/install.ps1, then launch Cairn.exe.
```

### Terminal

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

### Direct Download

Download installers from [GitHub Releases](https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview):

| Platform | Package |
|---|---|
| **macOS** | `Cairn-<version>-darwin-{arm64,x64}.dmg` |
| **Windows** | `Cairn-<version>-windows-x86_64.zip` |
| **Linux** | [Self-host server & Runner](#self-host) |

<details>
<summary id="self-host">Self-host server &amp; extra Runners</summary>

Requirements: **Node.js 24** (see `.nvmrc`), **pnpm**, and **Git**.

```sh
git clone https://github.com/cairn-workspace/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

Connect from the desktop app to `http://127.0.0.1:8787` (state lives in `~/.cairn`). Attach another machine as a Runner:

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn-runner start --server http://127.0.0.1:8787
```

See [docs/getting-started.md](./docs/getting-started.md) for Linux service setup and Docker deployment.

</details>

## Why Cairn

| Capability | What it means day to day |
|---|---|
| **Compounding memory** | A correction worth keeping becomes memory the Coordinator brings back when it matters, and a failed run writes its lessons into the next attempt. <!-- claim: memory --> |
| **Repeat mistakes become checks** | The second time you correct the same thing, the Coordinator points at the saved rule and offers to add a repository check as a task. It never installs one unasked. <!-- claim: repeat-check --> |
| **Research, then build** | Before it changes anything, a thread reads how strong open-source projects solved the problem, then decides the implementation details itself. <!-- claim: research-first --> |
| **Your machines, your subscriptions** | One Runner per machine executes threads in isolated git worktrees using your existing ChatGPT / Codex, Claude Code, OpenCode, Devin, Antigravity, Pi, or API key. Cairn resells no compute, and code and credentials stay on your hardware. <!-- claim: own-machines --> |
| **Approval gates** | Merges, external sends, deletions, and credential changes wait for your explicit yes. <!-- claim: irreversible-approval --> |

> **What ships today vs. planned:** Memory, repeat-mistake check proposals, retry lessons, multi-machine runners, and approval gates ship today. Non-repository personal projects such as mail, calendar, and job search are planned and not available yet.

## How Cairn Works

1. **Describe the outcome.** Ask the Coordinator in plain language from your desktop, WeChat, or Slack.
2. **Isolated execution.** Each task runs in its own git worktree on an online Runner — never colliding with the branch you are editing.
3. **Only real decisions reach you.** Routine choices stay with the agent. Anything irreversible comes back as one clear question.

| Signal | What Cairn does |
|---|---|
| **Correct once** | Saves the lesson to memory and recalls it in relevant future work |
| **Correct twice** | Points to the saved rule and proposes adding a repository check |
| **Run fails** | Injects the failure lesson into the retry context |

## Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients & Channels"]
        direction LR
        MAC["macOS App<br/>apps/nsh"]
        WIN["Windows App<br/>apps/nsh"]
        CHAT["WeChat · Slack · Tailscale"]
    end

    subgraph Server["Control Plane · apps/server"]
        direction LR
        API["Hono REST & SSE"]
        COORD["Coordinator · Memory · Approvals"]
        DB[("SQLite + Drizzle ORM")]
        API --- COORD --- DB
    end

    subgraph Runners["Execution Runners · apps/daemon"]
        direction LR
        R1["Mac Runner<br/>Claude Code · Codex · Antigravity"]
        R2["Linux Runner<br/>OpenCode · Pi · Devin · ACP"]
        R3["Windows Runner<br/>Isolated Git Worktrees"]
    end

    Clients -->|"HTTPS / SSE"| Server
    Runners -->|"Outbound WebSocket"| Server
```

## First Task in 3 Minutes

1. **Connect a model.** Under **Settings → Model**, sign in with ChatGPT, connect Claude on a Runner, or add an API key.
2. **Verify your Runner.** Open **Settings → Runners** to confirm your machine is online.
3. **Pick a repo and delegate.** Click **New project → Select repo → Local folder** and hand off a scoped task. See the [first-task guide](https://cairne.org/docs/first-task/).

## Who It's For

**Good fit if you:**
- write code daily and want agents handling research, edits, and tests while you keep final say;
- have an always-on machine (Mac mini, desktop, home server, or VPS) and want to check in remotely;
- already pay for Claude Code, ChatGPT / Codex, or API keys and prefer code and credentials to stay on your hardware.

**Not the right fit if you want:**
- a shared multiplayer team workspace with pooled billing ([Amp Spaces](https://ampcode.com/docs/spaces) or [Multica](https://github.com/multica-ai/multica));
- only a thin GUI wrapper where you manually drive every CLI step ([T3 Code](https://github.com/pingdotgg/t3code));
- an assistant whose home is Telegram or WhatsApp ([OpenClaw](https://github.com/openclaw/openclaw) or [Hermes Agent](https://github.com/NousResearch/hermes-agent));
- today, a zero-install hosted cloud service.

## Documentation

| Document | Contents |
|---|---|
| [cairne.org/docs/intro](https://cairne.org/docs/intro/) | Product overview, architecture, and FAQ |
| [docs/getting-started.md](./docs/getting-started.md) | Server setup, runner enrollment, Docker, source builds |
| [docs/configuration.md](./docs/configuration.md) | Server and daemon environment variables |
| [docs/deploy/tailscale-mobile.md](./docs/deploy/tailscale-mobile.md) | Private phone access over Tailscale |
| [docs/privacy.md](./docs/privacy.md) | Local storage and external integration boundaries |
| [CONTEXT.md](./CONTEXT.md) | Domain model and canonical terminology |
| [eval/README.md](./eval/README.md) | Self-use acceptance evals |

<details>
<summary>Repository layout</summary>

| Path | Contents |
|---|---|
| `apps/server/` | Control plane: Hono REST + SSE + SQLite (`@xiechimon/cairn`) |
| `apps/daemon/` | Execution runner daemon (`@xiechimon/cairn-cli`) |
| `apps/nsh/` | Native desktop client (`dev.cairn.nsh`) |
| `packages/shared/` | Shared types, protocol contracts, and `data/site-config.json` (`@cairn/shared`) |
| `site/` | Website and docs (`https://cairne.org`, Astro + Starlight) |
| `infra/` | Deployment, Docker, systemd, launchd, and Cloudflare Worker configs |
| `integration/` | Cross-process integration tests |
| `eval/` | Real-model evaluation harnesses |
| `scripts/` | Gates, landing, release, and ops tooling |

</details>

## Community

- Questions & showcases: [GitHub Discussions](https://github.com/cairn-workspace/cairn/discussions)
- Bug reports & tasks: [GitHub Issues](https://github.com/cairn-workspace/cairn/issues)
- Security disclosures: please follow [SECURITY.md](./SECURITY.md)

Cairn is built with Cairn: agents inside it pick up tickets and open pull requests.

## Acknowledgments

Cairn learned from products we studied and used ourselves (no code copied; bundled dependencies below):
[Raycast Agents](https://www.raycast.com) (desktop UI reference) · [Linear](https://linear.app) · [Paseo](https://github.com/getpaseo/paseo) · [OpenClaw](https://github.com/openclaw/openclaw) · [Amp](https://ampcode.com) · [Orca](https://github.com/stablyai/orca) · [T3 Code](https://github.com/pingdotgg/t3code) · [Multica](https://github.com/multica-ai/multica) · [Claude Code](https://claude.com/product/claude-code) · [Codex](https://github.com/openai/codex) · [pi](https://github.com/badlogic/pi-mono)

## Third-Party Credits

- Desktop UI runtime [nsh](https://nsh.dev) (native macOS / Windows shell)
- Server framework [Hono](https://hono.dev) — MIT License
- Database [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) — MIT License & [Drizzle ORM](https://orm.drizzle.team) — Apache-2.0
- Execution engine [pi SDK](https://github.com/badlogic/pi-mono) — MIT License
- Agent runtime & desktop control [@botiverse/oar](https://github.com/botiverse/oar) & [cua-driver](https://github.com/trycua/cua) — MIT License
- Agent & tool protocols [MCP SDK](https://modelcontextprotocol.io) & [ACP SDK](https://agentclientprotocol.com)
- Terminal & browser automation [node-pty](https://github.com/microsoft/node-pty), [xterm.js](https://xtermjs.org), and [Playwright](https://playwright.dev) — MIT / Apache-2.0
- Website & docs [Astro](https://astro.build) & [Starlight](https://starlight.astro.build) — MIT License
- Icons [lucide](https://lucide.dev) — ISC License
- Fonts Instrument Sans / Source Serif 4 / JetBrains Mono — SIL Open Font License 1.1

## Support

If Cairn saves you time, consider starring the repository on GitHub — or run `gh repo star cairn-workspace/cairn`.

## License

Apache-2.0 — see [LICENSE](./LICENSE). Contributions use DCO sign-off (`Signed-off-by`), see [CONTRIBUTING.md](./CONTRIBUTING.md).
