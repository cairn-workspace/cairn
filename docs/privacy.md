# Privacy

Cairn is self-hosted and has no built-in product analytics, advertising trackers, or background crash reporting. By default, your projects, conversations, tasks, memory, and credentials stay on your own server and Runner machines. Data leaves your machines only through integrations, authentication, observability, or explicit actions you configure or trigger.

## What Cairn stores locally

- **Server data directory** (`~/.cairn/server` for npm, `~/Library/Application Support/com.xiechimon.cairn/server` on macOS, `%APPDATA%\com.xiechimon.cairn\server` on Windows, or `/data` in Docker):
  - `server.db`: SQLite database holding conversations, tasks, projects, schedules, memory documents, routing rules, and encrypted credentials.
  - `secretbox.key`: encryption key used to seal model API keys, subscription tokens, secrets & environment variables, and integration credentials stored in `server.db`.
  - `vapid.json`: Web Push key pair generated on first start.
  - Hosted Git repositories, task attachments, and session records. In-app feedback reports are stored in the `feedback_report` table in `server.db`.
- **Runner data directory** (`~/.cairn` for CLI Runners, or the desktop app's bundled runner folder):
  - `machine.json` (Runner enrollment credentials), `daemon.log`, and `workspaces/` (isolated git worktrees where tasks execute directly on the Runner host).
  - `browser-profiles/` on a Runner: cookies and logins made in the browser Cairn runs for the Coordinator, one profile per thread. It is separate from your own Chrome profile.
  - Isolated per-agent configuration and history directories (for example `<home>/claude`), separate from your personal `~/.claude` or `~/.gemini`, carrying in only your sign-in.

## Task session records

When a task run finishes, the Runner uploads that session's record (the agent's messages, tool calls, and tool output) to your Cairn server (the `--server` you configured). This upload goes only to your own server, not to any third party. The server stores it under its attachments directory to support resuming sessions across machines and exporting trajectories.

Before uploading, the Runner replaces strings that look like secrets (GitHub and `sk-` style keys, bearer tokens, `token=` values) with `[REDACTED]`. If it cannot redact a record, it skips uploading it. Source code and file contents printed by the agent are uploaded as they appear, so treat the server's disk as holding anything an agent read.

The server keeps a session record for as long as its session exists; it deletes the record of a removed session after a 7-day grace period.

## What leaves your machines when configured

Data is sent to external services only when you connect an integration, enable an optional service, or trigger an explicit action:

- **Model providers & subscriptions (`Settings → Model`)**: Prompts, conversation context, tool results, and relevant code snippets are sent to the model providers, subscription backends, or custom endpoints you connect (such as Anthropic, OpenAI / ChatGPT subscription, Google, xAI, GitHub Copilot, Devin, Antigravity, or a custom OpenAI/Anthropic-compatible endpoint). Each provider processes requests under its own terms and privacy policy. To extract durable memories after a conversation has been idle, Cairn sends a bounded excerpt of the new messages, existing memory, and project names to a usable configured HTTP model: first the explicit compaction model, then the current chat model, then the team's default HTTP model. This destination can differ from the chat subscription or provider. Cairn sends nothing for this purpose without a usable HTTP model.
- **GitHub**: When you connect GitHub or work on a GitHub repository, Cairn communicates with GitHub's API and Git endpoints for repository metadata, branches, pull requests, issues, checks, reviews, and OAuth or GitHub App authentication.
- **MCP servers and mail (`Settings → Apps`)**:
  - External MCP servers you add receive the tool calls and arguments sent to those servers.
  - If you configure IMAP/SMTP mail accounts, Cairn communicates directly with the mail servers you specify.
- **Chat apps (`Settings → Chat apps`)**: If you connect Slack or WeChat, messages and replies exchanged through those bots travel through the corresponding messaging platform.
- **Push notifications and remote access (`Settings → Remote access`)**:
  - Enabling Web Push sends notification payloads through your browser vendor's push service.
  - Enabling Tailscale Serve communicates with the local Tailscale daemon for tailnet identity verification and private HTTPS routing.
  - Zero-LAN WebRTC remote access keeps an outbound hibernating WebSocket room open to `CAIRN_SIGNAL_URL` (default `wss://signal.cairne.org`) authenticated with an HMAC token derived from `secretbox.key`, and supplies `CAIRN_WEBRTC_ICE_SERVERS` (default `stun:stun.cloudflare.com:3478`) for NAT traversal; only peer-connection SDP/ICE metadata crosses the relay while session tokens and `/api/*` traffic stay end-to-end encrypted inside DTLS DataChannels. Set `CAIRN_SIGNAL_URL=off` (or `""`) to disable all external signaling and STUN connections and stay in local `private` mode.
  - Pairing links (`cairn://pair`) include `CAIRN_RELAY_URL` (default `wss://relay.cairne.org/v1`), a blind `Noise_NK_25519_ChaChaPoly_SHA256` WebSocket relay hosted on Cloudflare Workers + Durable Objects with zero plaintext visibility. Set `CAIRN_RELAY_URL=off` (or `""`) to omit the hosted relay or point it at your own self-hosted deployment.
- **Optional observability / Langfuse (`Settings → Tracing`, or `CAIRN_OTEL_ENDPOINT` / `CAIRN_OTEL_ENV_FILE`)**: Off by default. When turned on, the server exports OpenTelemetry (OTLP) spans covering Coordinator turns, task steps, tool execution, and token usage, including message text and tool input and output, to the endpoint you specify (such as a self-hosted or cloud Langfuse instance), with secret redaction applied before export.
- **Optional Clerk authentication (`CAIRN_CLERK_*`)**: Off by default on self-hosted installations. When configured for a remote or hosted deployment, browser sign-in uses Clerk and the server verifies session JWTs against the configured Clerk JWKS URL.
- **Explicit user-initiated actions**:
  - **In-app feedback**: Nothing is sent without you submitting it. Submitting feedback (in the app or via `cairn feedback submit`) writes a durable row to the `feedback_report` table in `server.db` and sends the sanitized report to the configured endpoint (default `https://feedback.cairne.org/submit`; set `CAIRN_FEEDBACK_ENDPOINT` to a URL or clear it to disable external delivery and keep reports local). Before anything leaves your server, Cairn redacts tokens, session cookies, and usernames in home paths from the message, route, and error summary, and (when log inclusion is enabled, including Windows Doubao native logs under `%LOCALAPPDATA%\doubao_cli\logs`) bounded tails of recent local `.log` files. `server.db` keeps the sanitized report, fingerprint, delivery status, and resulting GitHub issue URL (sent rows are pruned after 30 days, rejected rows after 7 days). The feedback relay groups reports with the same fingerprint into one GitHub issue labeled `user-feedback` and never treats report text as instructions.
  - **macOS desktop updates**: Cairn for Mac checks GitHub Releases for newer desktop versions and downloads update packages from GitHub.
  - **Coordinator browser on a Mac**: The Runner downloads its pinned Chrome for Testing from Google (`storage.googleapis.com`) and runs it without a window, in a profile separate from your own Chrome. Pages the Coordinator opens receive ordinary browser requests.
  - **Your own Chrome**: On a computer with Google Chrome or Chromium installed, only when you ask the Coordinator to use your own browser, the Runner starts the browser-control server bundled with Cairn, which talks on that computer to the companion extension you install from the Chrome Web Store and keeps its pairing in a folder in your home directory. Pages it opens use your Chrome profile and its signed-in sessions; nothing leaves that computer beyond the requests those pages make.
  - **Optional web tools**: Running `cairn-runner web-tools install` or enabling Agent Reach downloads packages from GitHub and PyPI only when you invoke those commands.

## Where to ask

Questions about this document go to the [Q&A category](https://github.com/cairn-workspace/cairn/discussions) or the issue tracker. Security reports follow [SECURITY.md](../SECURITY.md).
