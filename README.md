<div align="center">
  <img src="apps/web/public/icon-512.png" alt="Cairn" width="64" height="64">
  <h1>Cairn</h1>

  <p><b>An open-source agent harness that gets better at your work.</b></p>

  <p>
    <a href="https://cairn.xmon.me">Website</a> ·
    <a href="./docs/getting-started.md">Docs</a> ·
    <a href="https://github.com/xiechimon/cairn/discussions">Discussions</a> ·
    <b>English</b> | <a href="./README.zh.md">Simplified Chinese</a>
  </p>

  <p>
    <a href="https://github.com/xiechimon/cairn/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/xiechimon/cairn/ci.yml?branch=main&style=flat-square&label=CI"></a>
    <img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-173a2f?style=flat-square">
    <img alt="Self-hosted" src="https://img.shields.io/badge/self--hosted-SQLite-173a2f?style=flat-square">
  </p>

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-en-dark.webp">
    <img alt="Cairn on a MacBook, installed as a web app, with a thread report open beside the Coordinator chat" src="docs/assets/readme/hero-en-light.webp" width="100%">
  </picture>
</div>

Cairn runs your coding agents on your own machines, with your own subscriptions, and works to make them better at your work over time. Today it remembers what you correct, turns a mistake that repeats into a check in your repo, and carries a failed run's lessons into the retry. You tell one Coordinator what you want; it opens a thread for each piece of work and comes back when a decision is yours.

## What you get

- **It remembers your corrections.** A correction worth keeping becomes memory the Coordinator brings back when it matters, and a failed run writes its lessons into the next attempt. <!-- claim: memory -->
- **A mistake you correct twice becomes a check.** The second time you correct the same thing, the Coordinator points at the saved rule and offers to add a repository check as a task. It never installs one unasked. <!-- claim: repeat-check -->
- **Research, then build.** Before it changes anything, a thread reads how strong open-source projects solved the problem, then decides the details itself. <!-- claim: research-first -->
- **Your machines, your subscriptions.** One Runner per machine runs threads in their own git worktree, on your ChatGPT / Codex subscription, Claude Code, or an API key. Cairn resells no compute, and code and credentials stay on your machines. <!-- claim: own-machines -->
- **Nothing irreversible without your yes.** Merges, sends, deletes and credential changes wait for you. <!-- claim: irreversible-approval -->

What ships today is the learning itself, not the promise: memory, the repeat-mistake check proposal and retry lessons. Mail, calendar and job search as projects with no repository are still planned.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/work-en-dark.webp">
    <img alt="A thread at work: it searched an export implementation, read two open-source projects, edited one file and ran the tests" src="docs/assets/readme/work-en-light.webp" width="360">
  </picture>
</p>

## It researches and decides on its own

You decide what you want and the architecture. The thread does the rest:

1. **Reads the prior art.** It finds two or three strong open-source implementations, reads their source rather than their README, and compares them.
2. **Decides the details.** Libraries, file layout, naming and tests are its call, unless your rules say to ask.
3. **Asks only what is yours.** A real architecture, product or irreversible call comes back as one question with options, evidence and a recommendation; the rest it decides and says why.

## Install

**On a Mac**, download Cairn for Mac from the [latest release](https://github.com/xiechimon/cairn/releases/latest): `-arm64.dmg` for Apple silicon, `-x64.dmg` for Intel. Drag Cairn to Applications and open it. The app is not notarized yet, so macOS blocks the first launch: open System Settings, then Privacy & Security, and click **Open Anyway** next to Cairn (on macOS 14 and earlier, right-click Cairn in Applications and choose Open). The app runs Cairn and a Runner on this Mac and signs you in.

The bundled Runner includes **pi**, which can run tasks with your Codex subscription or a provider API key. You do not need to install pi or the Codex CLI. Claude Code is an optional separate runtime, not a prerequisite.

**On Windows**, download the x64 installer or ZIP from the same [latest release](https://github.com/xiechimon/cairn/releases/latest). It starts its own server and Runner and signs you in, and updates itself in place.

**On Linux**, download the x64 portable archive from the same [latest release](https://github.com/xiechimon/cairn/releases/latest), or [build it from source](./apps/desktop/README.md#linux-x64-archive). There is no Linux automatic update. The archive needs a graphical Linux session and Git, and like the Mac app it starts its own server and Runner and signs you in locally.

**For a standalone server or an extra Runner**, use Node.js 22.19+ on the 22 or 24 LTS line, pnpm and Git:

```sh
git clone https://github.com/xiechimon/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

This serves Cairn at **<http://127.0.0.1:8787/app>** and creates the database under `~/.cairn`. Then, on each machine where agents should work (the script downloads the Runner from the latest GitHub release, which then updates itself):

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn start --server http://127.0.0.1:8787
```

It prints a link; open it in the browser where Cairn is open and approve the machine. Use your server's address instead when the Runner is on another machine. On Linux, `cairn start` also keeps the Runner running across logouts and reboots ([details](./docs/getting-started.md#keep-the-daemon-running-on-linux)).

### Connect a model and get your first result

1. In **Connect models**, choose **ChatGPT subscription**. Open the displayed device-login link in your browser, sign in to your own OpenAI account, and enter the code. Keep Cairn open until authorization completes. This connects your subscription inside Cairn; `codex login` is not required. Alternatively add your own provider API key or custom endpoint. Later connections live under **Settings → Model** (in the **Providers** section).
2. Review **Confirm settings** and the model for **Coordinator** (tasks default to the Coordinator model), then click **Confirm and start chatting**. On a fresh installation with only a ChatGPT subscription connected, **Coordinator** selects **GPT-6.1 Sol**, with tasks using **pi**. Other connections or saved rules can change the selection; use the actual confirmation screen, not a presumed universal default.
3. Check that a Runner is online under **Settings → Runners** (the desktop app starts and approves its bundled Runner automatically).
4. Choose **New project → Select repo → Local folder** and select a small, initialized Git repository on that Runner. This needs no GitHub connection. Ask, for example, “Change the README title to Hello; do not push or merge.” Open **Tasks** to inspect the change and test results. Completed work stays on its task branch until you ask to merge. [First-task walkthrough and a throwaway repository](./site/src/content/docs/docs/first-task.mdx).

For optional Claude Code tasks, install `claude` on each Runner and connect a subscription token from `claude setup-token` under **Settings → Model**; a local CLI login alone does not supply Cairn's task subscription. Devin downloads only after a Devin subscription is connected and enabled. See [model connection details](./site/src/content/docs/docs/models.mdx). To follow along from your phone, see [private access over Tailscale](./docs/deploy/tailscale-mobile.md). Running the server in Docker and building from source are in [getting started](./docs/getting-started.md).

## "Wait, what are you selling?"

Today, nothing. All code is Apache-2.0 with no feature gating. There is no hosted service and no resold compute: Cairn runs on your machines with your subscriptions. Self-hosting stays free with full functionality.

## Who it's for

Cairn is for one person, not a team: you run your own copy, and someone else who wants it runs theirs.

It fits you if you:

- write code, or work alongside code, and want agents to do the work in the background while you only make the calls;
- have a machine that can stay on (a desktop, a home server or a VPS), and ideally a laptop or a phone to follow along from;
- already pay for Claude Code or Codex, or have an API key, and want to keep using them rather than buy compute again;
- want your code, mail and credentials to stay on your own machines.

It is not the right fit if you want:

- a tool for a team to share, with shared channels, roles and billing ([Amp Spaces](https://ampcode.com/docs/spaces) or [Multica](https://github.com/multica-ai/multica));
- only a better interface for driving Claude Code or Codex yourself ([T3 Code](https://github.com/pingdotgg/t3code));
- an assistant whose home is a chat app, such as Telegram or WhatsApp ([OpenClaw](https://github.com/openclaw/openclaw) or [Hermes Agent](https://github.com/NousResearch/hermes-agent)) — for cairn, chat apps are entry points, not the residence;
- today, a hosted service with nothing to install or keep running.

## Documentation

| Document | Contents |
|---|---|
| [docs/getting-started.md](./docs/getting-started.md) | Run the server, enroll a machine, Docker, deploy publicly, build from source |
| [docs/configuration.md](./docs/configuration.md) | Every server and daemon environment variable |
| [docs/deploy/tailscale-mobile.md](./docs/deploy/tailscale-mobile.md) | Private access from your phone over Tailscale |
| [eval/README.md](./eval/README.md) | The protected `eval/**` path and the self-use acceptance evals that replace the retired exam |
| [CONTEXT.md](./CONTEXT.md) | Domain model and glossary |

<details>
<summary>Repository layout</summary>

| Path | Contents |
|---|---|
| `CONTEXT.md` | Domain model & glossary — canonical terminology (Chinese interface terms ↔ English ↔ internal names) |
| `apps/web` | Web UI, React + vite (`@cairn/web`) |
| `apps/server` | Server: Hono REST + SSE + SQLite (workspace package `@xiechimon/cairn`) |
| `apps/daemon` | Executor daemon (workspace package `@xiechimon/cairn-cli`) |
| `packages/shared` | Protocol vocabulary, record shapes, brand-slot single source (`@cairn/shared`) |
| `docs/ops/` | Maintainer runbooks |
| `scripts/` | Build, CI and ops tooling |

</details>

## Community

Questions, setup help and "how do I do X with cairn" go to [GitHub Discussions](https://github.com/xiechimon/cairn/discussions): the **Q&A** category for questions and **Show and tell** for what you built. Bugs and feature work go to the [issue tracker](https://github.com/xiechimon/cairn/issues), where a maintainer labels them before an agent picks them up. Security reports go to neither place; see [SECURITY.md](./SECURITY.md). Cairn is built with Cairn: agents inside it take its own tickets and open the pull requests.

For details on what Cairn stores locally and what configured integrations or optional services send, see [docs/privacy.md](./docs/privacy.md).

## Acknowledgments

Cairn learned from products we read the source or docs of and used ourselves. No code is copied from them; bundled code and assets are listed under Third-party credits.

- [Amp](https://ampcode.com): threads, Spaces, runners across machines, and reading prior art before deciding.
- [T3 Code](https://github.com/pingdotgg/t3code): following work from any device and reconnecting cleanly.
- [Multica](https://github.com/multica-ai/multica): the runtime model of one machine running one agent CLI.
- [todos.dev](https://todos.dev): plans and reviews as stopping points in a task's life.
- [Claude Code](https://claude.com/product/claude-code), [Codex](https://github.com/openai/codex) and [pi](https://github.com/badlogic/pi-mono): the engines threads run on.

## Third-party credits

- Avatar font [Lorelei](https://www.figma.com/community/file/1198749693280469639) — © Lisa Wischofsky, CC0 1.0
- Fonts Instrument Sans / Source Serif 4 / JetBrains Mono — SIL Open Font License 1.1
- Icons [lucide](https://lucide.dev) — ISC License
- Emoji curation data [gitmoji](https://gitmoji.dev) — MIT License
- Execution engine [pi SDK](https://github.com/badlogic/pi-mono) — MIT License

## License

Apache-2.0 — see [LICENSE](./LICENSE). Contributions use DCO sign-off, not a CLA: see [CONTRIBUTING.md](./CONTRIBUTING.md).
