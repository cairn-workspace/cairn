# Getting started

Cairn is one server you connect to from the native desktop app (`apps/nsh`), plus a daemon on every machine that runs builds. The desktop app bundles the server and a local Runner so a new machine reaches its first task in under five minutes.

## Five-minute quickstart

1. **Install Cairn Desktop** (Mac Apple silicon `.dmg` or Windows `.zip` below) and open it — the app starts and signs into your bundled server and Runner automatically.
2. **Connect a model** in **Settings → Model → Providers** (ChatGPT subscription or provider API key).
3. **Send your first task** to the Coordinator and watch it run in a right-hand task tab.

For a headless Linux box or shared VPS, run the server in Docker below and point Cairn Desktop at it.

## Let your Agent install Cairn

Paste this into Claude Code, Codex, Cursor, or Antigravity:

```text
Install Cairn for me on this computer:
- On macOS: run https://cairne.org/install.sh (inspect the script first if you want), then open Cairn.app and confirm it launches.
- On Windows (PowerShell): run https://cairne.org/install.ps1 (inspect the script first if you want), then launch Cairn.exe from the Start Menu and confirm it opens.
```

## Cairn for Mac

Fastest terminal install (verifies SHA-256, clears quarantine with `xattr -cr`, and avoids the Gatekeeper popup):

```sh
curl -fsSL https://cairne.org/install.sh | sh
```

Or install via the Homebrew Tap (auto-syncs every 6h with `nsh-preview`):

```sh
brew tap cairn-workspace/tap && HOMEBREW_CASK_OPTS="--no-quarantine" brew install --cask cairn
```

Or download `Cairn-<version>-darwin-arm64.dmg` (or `-darwin-x64.dmg`) from the [preview release](https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview) and drag Cairn to Applications. Because the app is not notarized yet, macOS Sequoia and later may block the first launch: run `xattr -cr /Applications/Cairn.app` in Terminal, or open **System Settings → Privacy & Security** and click **Open Anyway** next to Cairn (never disable Gatekeeper globally with `spctl --master-disable`).

The app runs the server and a Runner on this Mac, approves that Runner and signs you in as the owner. The Runner includes pi: connect your ChatGPT subscription inside Cairn or add a provider API key; neither the Codex CLI nor Claude Code is required for this route. Follow [Connect a model](https://cairne.org/docs/models/). Claude Code is optional; its subscription setup is below.

## Cairn for Windows

Fastest PowerShell install (PowerShell 5.1+ / 7+; verifies SHA-256, extracts to `%LOCALAPPDATA%\Cairn`, and creates a Start Menu shortcut):

```powershell
irm https://cairne.org/install.ps1 | iex
```

The desktop app is the whole install on Windows too. You can also download `Cairn-<version>-windows-x86_64.zip` from the [preview release](https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview), unzip it and run Cairn. The app runs the server and a Runner on this PC, approves that Runner, signs you in as the owner, and updates itself in place. The model connection is the same wizard as the Mac app.

## Cairn for Linux

There is no desktop app for Linux. Run the server as below and connect to it from the Cairn app on a Mac or Windows PC.

## Run the server

Requirements: Node.js 22.19+ on the 22 or 24 LTS line, pnpm (for example via `corepack enable`) and Git (these LTS lines ship prebuilt `better-sqlite3` binaries; other versions may fall back to source compilation and need a build toolchain).

```sh
git clone https://github.com/cairn-workspace/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

This starts the Cairn API on **http://127.0.0.1:8787**; connect to it from the Cairn app. The first boot creates the database under `~/.cairn`, runs migrations, and seeds a default team. Use a different port with `PORT=9000 pnpm start`.

The server listens on loopback only and always requires an access token for non-browser clients. The first start generates one in `~/.cairn/token` (mode 0600); `cairn token` (from the installed Runner) prints it for this machine only.

| Where the client is | How it signs in |
|---|---|
| The desktop app (bundled server) | Signed in already. |
| A desktop app on the server computer (`127.0.0.1` / `localhost`) | Signed in already, unless `CAIRN_REQUIRE_TOKEN` is set. |
| Any remote desktop or mobile client (e.g. over Tailscale) | A one-time pairing code from **Settings → Remote access**, or the sign-in password. |

Set the password under **Settings → Remote access → Sign-in password**. If you are locked out, run `cairn password` on the server host; it prints a new random one. To reach the server from another machine, put Tailscale Serve in front of loopback ([steps](./deploy/tailscale-mobile.md)). `CAIRN_AUTH=off` disables auth and works only on a loopback bind.

A signed-in or paired browser can use the whole of Cairn, including providers, settings and Runner approval, so pair only your own devices. **Signed-in devices** on the same page revokes one.

To approve a Runner without a browser, take the `enroll=` value from the link that `cairn-runner start --server` prints and confirm it with the owner token on the server host:

```sh
curl -s -X POST -H "Authorization: Bearer $(cairn token | head -1)" -H "Content-Type: application/json" \
  -d '{"enrollId":"<enroll value>"}' http://127.0.0.1:8787/api/machine/enroll/confirm
```

The desktop app approves its own Runner and needs none of this.

## Run builds on your own machines

The UI is fully usable without a daemon; register a machine when you want agents to actually run builds on it. On each machine that executes builds (Node.js 22.19+ and curl):

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn-runner start --server http://127.0.0.1:8787
```

The script downloads the Runner archive (`cairn-runner-<version>-<os>-<arch>.tar.gz`, built for macOS arm64/x64 and Linux x64) from the latest GitHub release into `~/.cairn-runner` and puts a `cairn` command in `~/.local/bin`. The Runner then updates itself from the same releases; do not reinstall it to update. The `@xiechimon/cairn-cli` npm package is no longer recommended: it is stuck at 0.2.3 and cannot follow current builds.

The first start prints an authorization link and an 8-character approval code (`XXXX-XXXX`). Enter the 8-character code in **Settings → Runners → Add Runner** in Cairn Desktop (or confirm its `enroll=` ID via `POST /api/machine/enroll/confirm` with your owner token as shown above) and the daemon connects by itself, keeping its credentials in `~/.cairn/machine.json`. When the Runner is on another machine, use the address that reaches your server instead. The first `cairn-runner start` also keeps the Runner running after restarts and crashes: on Linux as a systemd user service ([details](#keep-the-daemon-running-on-linux)); on macOS as the LaunchAgent `~/Library/LaunchAgents/app.cairn.runner.plist` (`app.cairn.runner.<hash>` for another `CAIRN_HOME`), which starts when you log in, so turn on automatic login for a Mac that must come back unattended. `cairn-runner stop` stops it and removes the service until the next `cairn-runner start`; there are also `restart`, `logs -f` and `status`.


## Public webpages and optional platform channels

Runners do not install Scrapling by themselves; first start downloads nothing for web pages. To add it, run `cairn-runner web-tools install` on the Runner: it installs Scrapling 0.5.1 with a private Python 3.12 and uv, needs access to GitHub and the Python package index, and no account, API key, system Python or administrator password. Without it, agents read public pages with their own web tools.

The installation lives beside the Runner's state directory: `${CAIRN_HOME}-web-tools` (normally `~/.cairn-web-tools`), not inside its private credentials directory. Agents receive its commands on PATH, including pi and Claude Code. When it is installed they use `scrapling extract get "https://example.com" page.md`. The machine reports `capabilities.scrapling.version` only after the HTTP fetcher imports successfully; readiness refreshes at most every ten minutes.

No Chromium browser is downloaded by default. The official HTTP extras still include browser-related Python packages: a Linux x64 installation measured about 367 MiB for packages, 112 MiB for Python and 37 MiB for uv, excluding shared download caches. Other platforms and dependency versions vary. Browser rendering is separate: run the private `scrapling install` only when needed, after approving its additional Chromium download and, on Linux, possible privileged OS dependency installation. Neither HTTP nor browser fetching bypasses a site's login requirements or access rules.

Agent Reach is **off by default**. Older Cairn versions did not install it either, but automatically ran doctor when an existing installation was on PATH and discovered its local skill. To enable it on a CLI Runner:

```sh
cairn-runner web-tools agent-reach --enable
cairn-runner restart
cairn-runner web-tools agent-reach doctor
cairn-runner web-tools agent-reach add <channel>
```

Enabling reuses an existing installation or installs the official GitHub release, never the unrelated `agent-reach` package on PyPI. It does not run global setup, log in, import cookies, or enable all channels. Follow the requested channel's doctor/add instructions: for example, GitHub may need `gh auth login`; social platforms may need their own browser login or explicitly supplied cookies, and some services need their own API key. There is no single Cairn login that authenticates every channel. Use `cairn-runner web-tools agent-reach --disable` and restart to turn off its doctor reporting and agent skill discovery again. Existing tools, skills, settings and credentials are never uninstalled or deleted.

For the Mac app, use its bundled Runner from Terminal, rather than installing a second CLI. With Cairn in `/Applications`, enable it with:

```sh
RES=/Applications/Cairn.app/Contents/Resources/resources
CAIRN_HOME="$HOME/Library/Application Support/com.xiechimon.cairn" \
  "$RES/node" "$RES/runner/dist/cli.mjs" web-tools agent-reach --enable
```

Quit and reopen the app. The same command prefix with `web-tools agent-reach doctor`, `web-tools agent-reach add <channel>` or `web-tools agent-reach --disable` manages that Runner. Adjust the app path if it is installed elsewhere. Agents use the private commands directly; terminal users can also prepend `${CAIRN_HOME}-web-tools/scrapling/bin` to their PATH to run Scrapling themselves.

## Use your Claude subscription on your machines

A Claude account is signed in on a Runner and used by the official Claude Code there.

1. **Install Claude Code on the Runner.** Open **Settings → Runners**, choose the Runner and click **Install** next to Claude Code under **Harness**.
2. **Add the account.** In **Settings → Model → Providers**, choose the Claude subscription, click **Add account** and pick the Runner. If Claude Code is already signed in there, click **Import**; otherwise click **Start sign-in**, open the page and paste back the code it shows.
3. **Copy it to other Runners** with **Sync accounts**. Several accounts and automatic switching are described in [Agents, accounts and models](https://cairne.org/docs/runtimes/).
4. **Choose the models** under **Settings → Model → Routing & frequent**.

If tasks do not start, the Runner's **Harness** list says why: **Not installed**, **Not signed in**, **Keychain locked** or **Probe failed**. For a ChatGPT subscription use the in-app sign-in instead; it needs no agent program on the Runner.

## Run the server in Docker

Only the server is containerized; agents run through a daemon on your own machines. The image binds `0.0.0.0` and keeps all state under `/data`:

```sh
docker build -t cairn -f infra/docker/Dockerfile .
docker run -d --name cairn -v cairn-data:/data \
  -e CAIRN_TOKEN="$(openssl rand -hex 32)" \
  -e CAIRN_PASSWORD="replace-with-8+-char-password" \
  -p 127.0.0.1:8787:8787 cairn
```

The image sets `CAIRN_REQUIRE_TOKEN=1`: without a non-empty `CAIRN_TOKEN` (or `<CAIRN_HOME>/token`) the container logs the reason and exits with code 1 instead of serving an open API on a public address. When `CAIRN_PASSWORD` is set (8–256 characters) on a fresh `/data` volume, the container hashes it into `/data/owner-password.json` (`0600`) on first start so you can sign in immediately from Cairn Desktop; later restarts keep any password you changed in **Settings → Remote access** or by running `docker exec cairn cairn password` inside the container. Back up the whole `/data` volume (especially `secretbox.key`, attachments, repos, and Coordinator files), or enable continuous SQLite WAL replication to S3/R2/Tigris alongside `CAIRN_HOME` backups by setting `CAIRN_LITESTREAM_BUCKET`, optional `CAIRN_LITESTREAM_ENDPOINT` / `CAIRN_LITESTREAM_PATH` / `CAIRN_LITESTREAM_REGION`, and standard `LITESTREAM_ACCESS_KEY_ID` / `LITESTREAM_SECRET_ACCESS_KEY` credentials — on an empty `/data/server` volume the container restores `server.db` before Node starts, and on `SIGTERM` Cairn drains SSE/keep-alive sockets cleanly while Litestream flushes its final WAL sync. Because `secretbox.key` lives outside `server.db`, keep `secretbox.key` in persistent volume backups or whole-account exports too. Terminate TLS in front of the container (a reverse proxy, or the platform's HTTPS domain), since the bearer token travels in a header. For a ready-made VPS stack with Caddy automatic HTTPS and `restart: unless-stopped`, use [infra/compose/docker-compose.yml](../infra/compose/docker-compose.yml) and follow [Self-host Cairn on a VPS with Docker Compose](./deploy/self-hosted-vps.md).

## Develop from source

Requires Node.js >= 22.19 and pnpm (e.g. via `corepack enable`).

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm start        # starts the server
```

The watch-mode dev stack, one process each: `pnpm dev:server`, `pnpm dev:daemon`, and `nsh dev` inside `apps/nsh`.

## Keep the daemon running on Linux

Tasks run directly on the Runner host in isolated git worktrees; no container runtime or bubblewrap sandbox is required. On Linux, the first `cairn-runner start` installs the Runner as a systemd user service, `~/.config/systemd/user/cairn-daemon.service` (`cairn-daemon-<hash>.service` for another `CAIRN_HOME`), enables and starts it, and turns on lingering with `loginctl enable-linger` so it starts at boot before anyone logs in. The Runner then comes back by itself after a reboot, a logout or a crash. If lingering is refused, the service starts when you log in, and `cairn-runner start` prints the `sudo loginctl enable-linger <user>` command for boot-time start.

`cairn-runner start` again is safe: a running service is left alone. Options such as `--server`, `--name` or `--workspaces-dir` given to `cairn-runner start` or `cairn-runner restart` replace the ones the service was started with and take effect at `cairn-runner restart`; without options both keep them. `cairn-runner status` names the service. `cairn-runner stop` stops and disables the service and deletes its unit file, so the Runner stays off, also after a reboot, until the next `cairn-runner start`; it is also the first step to uninstall (then delete `~/.cairn-runner` and `~/.local/bin/cairn-runner`, and run `loginctl disable-linger` if nothing else of yours needs to run while you are logged out). A unit file you wrote yourself under the same name is used as is and never rewritten or deleted.

The service keeps `PATH`, locale, proxy and `CAIRN_*` variables from the shell that ran `cairn-runner start` in `runner-service-env.json` inside `CAIRN_HOME` (mode 0600), and also reads your login shell's environment when it starts. Run `cairn-runner restart` after changing them. After moving Node.js (for example with nvm), run `cairn-runner restart` with your options to write the new path. Without a systemd user manager (most containers, WSL without systemd), `cairn-runner start` runs the Runner as a plain background process and says it will not come back after a reboot; use `cairn-runner start --foreground` under your own process manager instead.

## Next steps

- Every server and daemon environment variable: [configuration.md](./configuration.md).
- Private access from your phone over Tailscale: [deploy/tailscale-mobile.md](./deploy/tailscale-mobile.md).
