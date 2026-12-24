<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/cairn-wordmark-dark.svg">
    <img src="docs/assets/readme/cairn-wordmark-light.svg" alt="Cairn" height="64">
  </picture>

  <p><b>One desktop workspace for all your coding agents — on your own machines and subscriptions.</b></p>
  <p>Open-source (Apache-2.0) personal agent workspace with compounding memory, isolated git worktrees, and approval gates.</p>

  <p>
    <a href="https://cairne.org"><b>Website</b></a> ·
    <a href="https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview"><b>Download</b></a> ·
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

## Why Cairn

| Capability | What it means day to day |
|---|---|
| **Compounding memory** | A correction worth keeping becomes memory the Coordinator brings back when it matters, and a failed run writes its lessons into the next attempt. <!-- claim: memory --> |
| **Repeat mistakes become checks** | The second time you correct the same thing, the Coordinator points at the saved rule and offers to add a repository check as a task. It never installs one unasked. <!-- claim: repeat-check --> |
| **Research, then build** | Before it changes anything, a thread reads how strong open-source projects solved the problem, then decides the implementation details itself. <!-- claim: research-first --> |
| **Your machines, your subscriptions** | One Runner per machine executes threads in isolated git worktrees using your existing ChatGPT / Codex, Claude Code, OpenCode, Devin, Antigravity, Pi, or API key. Cairn resells no compute, and code and credentials stay on your hardware. <!-- claim: own-machines --> |
| **Approval gates** | Merges, external sends, deletions, and credential changes wait for your explicit yes. <!-- claim: irreversible-approval --> |

> **What ships today vs. planned:** Memory, repeat-mistake check proposals, retry lessons, multi-machine runners, and approval gates ship today. Non-repository personal projects such as mail, calendar, and job search are planned and not available yet.

## How Cairn works

1. **Describe the outcome.** Ask the Coordinator in plain language from your desktop or phone (for example over Tailscale, WeChat, or Slack).
2. **Isolated execution.** Each task runs in its own git worktree on an online Runner — never colliding with the branch you are editing. Before editing code, it inspects strong prior art.
3. **Only real decisions reach you.** Routine choices stay with the agent. Anything irreversible or genuinely ambiguous comes back as one clear question with options and evidence.

| Signal | What Cairn does |
|---|---|
| **Correct once** | Saves the lesson to memory and recalls it in relevant future work |
| **Correct twice** | Points to the saved rule and proposes adding a repository check (waits for your yes) |
| **Run fails** | Injects the failure lesson into the retry context so the next attempt starts smarter |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/work-en-dark.webp">
    <img alt="A Cairn thread researching prior implementations, editing code in an isolated worktree, and running tests" src="docs/assets/readme/work-en-light.webp" width="380">
  </picture>
</p>

## Quick Start

### Let Your Agent Install It (Fastest)

Paste this into Claude Code, Codex, Cursor, or Antigravity:

```text
Install Cairn for me on this computer:
- On macOS: run https://cairne.org/install.sh (inspect the script first if you want), then open Cairn.app and confirm it launches.
- On Windows (PowerShell): run https://cairne.org/install.ps1 (inspect the script first if you want), then launch Cairn.exe from the Start Menu and confirm it opens.
```

### One-Line Terminal Install

**macOS (no Gatekeeper prompt):**

```sh
curl -fsSL https://cairne.org/install.sh | sh
```

The script fetches the latest macOS preview build (`latest.json`), verifies its SHA-256 checksum, installs `Cairn.app` to `/Applications`, clears the quarantine flag (`xattr -cr`), applies a local ad-hoc signature when needed, and prints the launch command.

**macOS (Homebrew Tap, auto-synced every 6h with `nsh-preview`):**

```sh
brew tap cairn-workspace/tap && HOMEBREW_CASK_OPTS="--no-quarantine" brew install --cask cairn
```

**Windows (PowerShell 5.1+ / 7+):**

```powershell
irm https://cairne.org/install.ps1 | iex
```

The script fetches `latest.json`, verifies the SHA-256 checksum of `windows-x86_64`, extracts Cairn to `%LOCALAPPDATA%\Cairn`, creates a Start Menu shortcut (pass `-CreateDesktopShortcut` for a Desktop shortcut), and prints launch instructions.

### Direct Download (DMG / Windows ZIP)

Download the latest preview build from [GitHub Releases (`nsh-preview`)](https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview):

| Platform | Package | Notes |
|---|---|---|
| **macOS (Apple Silicon / Intel)** | `Cairn-<version>-darwin-{arm64,x64}.dmg` | Bundles server, Runner, and local sign-in. Not notarized yet — run `xattr -cr /Applications/Cairn.app` or open **System Settings → Privacy & Security → Open Anyway** on first launch. |
| **Windows (x64)** | `Cairn-<version>-windows-x86_64.zip` | Unzip and run Cairn. Bundles server, Runner, and local sign-in, with in-place auto-updates. |
| **Linux** | [Self-host from source or Docker](#self-host-server--extra-runners) | Run with Docker or Node.js 24, pnpm, and Git. |

The bundled Runner includes **pi**, so you can start with your ChatGPT subscription or an API key without installing pi or Codex CLI separately. Optional runtimes such as Claude Code and Devin can be linked inside **Settings → Model**.

### Self-Host Server & Extra Runners

Requirements: **Node.js 24** (see `.nvmrc`), **pnpm**, and **Git**.

```sh
git clone https://github.com/cairn-workspace/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

Connect to **<http://127.0.0.1:8787>** from the Cairn app on Mac or Windows (state is stored under `~/.cairn`). To attach another Mac, desktop, or Linux server as a Runner:

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn-runner start --server http://127.0.0.1:8787
```

Open the printed pairing URL in Cairn to approve the machine. On Linux, `cairn-runner start` keeps the Runner alive across logouts and reboots ([details](./docs/getting-started.md#keep-the-daemon-running-on-linux)).

### First Task in 3 Minutes

1. **Connect a model.** Under **Settings → Model**, sign in with your ChatGPT subscription (browser device code), add a Claude account on a Runner, or add an API key / custom compatible endpoint.
2. **Verify your Runner.** Check **Settings → Runners** to confirm your local or remote machine shows online (the desktop app enrolls its bundled Runner automatically).
3. **Pick a repo and delegate.** Click **New project → Select repo → Local folder** (no GitHub OAuth required) and ask for a small scoped task. Completed work stays on its task branch until you approve merging. See the [first-task guide](https://cairne.org/docs/first-task/).

## Architecture at a Glance

```text
  macOS / Windows / Browser / Phone (Tailscale, WeChat, Slack)
                               │
                 ┌─────────────▼─────────────┐
                 │  Control Plane (Server)   │   apps/server · Hono + SSE + SQLite
                 │  Coordinator · Tasks ·    │
                 │  Memory · Approvals       │
                 └──────┬─────────────┬──────┘
                        │ outbound    │ outbound
          ┌─────────────▼──┐       ┌──▼──────────────┐
          │ Runner: Mac    │       │ Runner: Linux   │   apps/daemon · git worktrees
          │ Claude / Codex │       │ OpenCode / Pi / │   managed runtimes & tools
          │ Antigravity    │       │ Devin / ACP     │
          └────────────────┘       └─────────────────┘
```

## "Wait, what are you selling?"

Nothing, for now. All source code is **Apache-2.0** with no paid feature gating and no compute markup. There is no hosted cloud service today; a convenient hosted **Cairn Cloud** may come later, and self-hosting plus the desktop app stay free with full functionality.

## Who It's For

**Good fit if you:**
- write code or work close to it daily, and want agents handling research, edits, and tests while you keep final say;
- have an always-on machine (Mac mini, desktop, home server, or VPS) and want to check in from a laptop or phone;
- already pay for Claude Code, ChatGPT / Codex, or API keys and prefer not to pay for another cloud runtime;
- want source code, secrets, and history to stay on your own machines.

**Not the right fit if you want:**
- a shared multiplayer team workspace with channels, roles, and pooled billing ([Amp Spaces](https://ampcode.com/docs/spaces) or [Multica](https://github.com/multica-ai/multica));
- only a thin GUI wrapper where you manually drive every CLI step ([T3 Code](https://github.com/pingdotgg/t3code));
- an assistant whose home is Telegram or WhatsApp ([OpenClaw](https://github.com/openclaw/openclaw) or [Hermes Agent](https://github.com/NousResearch/hermes-agent));
- today, a zero-install hosted cloud service.

## Documentation

| Document | Contents |
|---|---|
| [cairne.org/docs/intro](https://cairne.org/docs/intro/) | Product overview, architecture, and FAQ |
| [docs/getting-started.md](./docs/getting-started.md) | Server setup, runner enrollment, Docker, public deploy, source builds |
| [docs/configuration.md](./docs/configuration.md) | All server and daemon environment variables |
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
| `apps/nsh/` | Native desktop client (macOS primary, Windows packaged) |
| `packages/shared/` | Shared types, protocol contracts, and `data/site-config.json` (`@cairn/shared`) |
| `site/` | Public website and docs (`https://cairne.org`, Astro + Starlight) |
| `infra/` | Deployment, Docker, systemd, launchd, and Cloudflare Worker configs |
| `integration/` | Cross-process integration tests |
| `eval/` | Real-model evaluation harnesses |
| `scripts/` | Gates, landing, release, and ops tooling |

</details>

## Community

- Questions & showcases: [GitHub Discussions](https://github.com/cairn-workspace/cairn/discussions)
- Bug reports & tasks: [GitHub Issues](https://github.com/cairn-workspace/cairn/issues)
- Security disclosures: please follow [SECURITY.md](./SECURITY.md) (never open a public issue)

Cairn is built with Cairn: agents inside it pick up tickets and open pull requests.

## Acknowledgments

Cairn learned from products we read the source or docs of and used ourselves (no code copied; bundled credits below):
[Raycast Agents](https://www.raycast.com) (desktop UI design reference) · [Amp](https://ampcode.com) · [Paseo](https://github.com/getpaseo/paseo) · [Orca](https://github.com/stablyai/orca) · [T3 Code](https://github.com/pingdotgg/t3code) · [Multica](https://github.com/multica-ai/multica) · [todos.dev](https://todos.dev) · [Claude Code](https://claude.com/product/claude-code) · [Codex](https://github.com/openai/codex) · [pi](https://github.com/badlogic/pi-mono)

## Third-Party Credits

- Avatar font [Lorelei](https://www.figma.com/community/file/1198749693280469639) — © Lisa Wischofsky, CC0 1.0
- Fonts Instrument Sans / Source Serif 4 / JetBrains Mono — SIL Open Font License 1.1
- Icons [lucide](https://lucide.dev) — ISC License
- Emoji curation data [gitmoji](https://gitmoji.dev) — MIT License
- Execution engine [pi SDK](https://github.com/badlogic/pi-mono) — MIT License

## License

Apache-2.0 — see [LICENSE](./LICENSE). Contributions use DCO sign-off (`Signed-off-by`), see [CONTRIBUTING.md](./CONTRIBUTING.md).
