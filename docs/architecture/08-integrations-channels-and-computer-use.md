# 08. Integrations, Chat Channels, Schedules & Computer Use

Beyond editing git repositories, Cairn connects to external SaaS tools, messaging apps, recurring automations, headless and signed-in browsers, native desktops, and interactive shells—all through typed server/runner contracts.

## Integration & Execution Surface

```mermaid
flowchart TD
  Server["apps/server"]
  Server --> Github["GitHub App / OAuth / Device Flow"]
  Server --> Mcp["MCP & Composio Connectors"]
  Server --> Im["Chat Channels (Slack / WeChat)"]
  Server --> Sched["Schedules (Cron / Webhook)"]
  Server --> Actions["Action Proposals (external-effects.ts)"]
  Server --> RemoteDev["Device Bridges (browser / desktop / PTY)"]
  RemoteDev --> Runner["apps/daemon"]
  Runner --> Headless["Headless Browser (agent-browser)"]
  Runner --> OwnChrome["Own Chrome Companion"]
  Runner --> Cua["Desktop CUA (apps/daemon/src/desktop)"]
  Runner --> Pty["Interactive PTY (pty-session-manager.ts)"]
```

## External Integrations (`apps/server/src/services/integrations/`)

| Integration | Key Modules | Security / Behavior Rule |
|---|---|---|
| GitHub | `github-app-token.ts`, `github-app-registration.ts`, `github-connection.ts`, `github-connection-device.ts`, `infra/app-token-mint/` | Scoped installation tokens minted over Unix socket; URL/header sanitization against option injection |
| Composio & Connectors | `composio.ts`, `composio-connectors.ts`, `connector-broker.ts`, `connector-url-safety.ts` | SSRF and URL safety checks before brokering external requests |
| MCP Paste & OAuth | `mcp-paste-parser.ts`, `mcp-paste-normalize.ts`, `mcp-servers-oauth.ts`, `mcp-servers-probe.ts` | Parses common MCP JSON/CLI snippets into validated connectors; relays OAuth cleanly |
| Secrets & Requests | `secrets.ts`, `apps/server/src/runtime/coordinator/secret-cards.ts` | Encrypted at rest via `secretbox.key`; write-only retrieval scoped per step; a request is a stored card that never holds the value and can be filled at any later time |
| Action Proposals | `apps/server/src/runtime/actions/action-proposals.ts`, `action-registry.ts`, `external-effects.ts`, `proposal-store.ts` | Irreversible external side effects require explicit proposal confirmation |

## Chat Apps (`apps/server/src/integrations/im/`)

- Supports Slack (`slack.ts`) and WeChat (`wechat.ts`) over one shared pipeline (`inbound.ts`, `routing.ts`, `delivery.ts`, `cards.ts`, `chunking.ts`, `formatting.ts`, `pairing.ts`, `pairing-store.ts`).
- Unknown senders must be paired/approved before interacting with the Coordinator.
- Decision cards (`ask_user` and merge confirmations) route answers through the exact same `answerChiefQuestion` handler used by Web and native clients.

## Schedules & Automations (`apps/server/src/state/schedules/`)

- Drives cron and one-shot recurring prompts (`scheduler.ts`, `scheduler-tick.ts`, `scheduler-fire.ts`, `schedule-cadence.ts`, `schedule-dispatch.ts`, `schedule-history.ts`).
- Inbound webhooks enter via `apps/server/src/routes/schedule-webhook.ts` and `schedule-webhook.ts` in services.
- Each run records full history and links back to its generated conversation or task.

## Browser, Desktop & PTY Control

1. **Coordinator headless browser (`apps/server/src/machines/agent-browser-computer.ts`, `browser-session.ts`, `browser-screen.ts`, `browser-vault.ts`, `apps/daemon/src/browser/`)**: Runs a pinned Chrome for Testing in an isolated profile per conversation; owners can inspect the screen and take over for login or 2FA.
2. **Own Chrome (`apps/daemon/src/machine/browser/own-browser-mcp.ts`, `apps/server/src/routes/resources/schedules-and-machines.ts`)**: Probes the local Browser MCP daemon in two layers—a zero-subprocess passive check (`daemon.json`, `GET /browsermcp/status`, and PID-scoped `daemon.log` tail) on presence heartbeats, and an authoritative WebSocket `/client?token=...` JSON-RPC check (`browser list`) cached by passive fingerprint or triggered manually via `POST /api/machines/:id/own-browser/check` (`machine.own_browser.check`). Reports `ownBrowser: true` and structured `ownBrowserStatus` (`connected` / `pairing` with 6-digit code / `paused` / `not-connected`), and exposes `user_computer_browser` on `MachineToolService` while keeping tokens and cookies strictly local to the owner's computer.
3. **Desktop CUA (`apps/server/src/machines/desktop-computer.ts`, `apps/daemon/src/desktop/`)**: Exposes structured accessibility/screen control behind owner-controlled permissions.
4. **Manual Shell PTY (`apps/server/src/machines/manual-shell-gateway.ts`, `apps/daemon/src/pty/pty-session-manager.ts`)**: Streams interactive terminal sessions over WebSocket subprotocols while keeping lifecycle guarded by TLA+ model `docs/tla/runtime/ManualShellPtyLifecycle.tla`.

## Related Decisions

- [04. Daemon Runners & Worktree Workspaces](./04-daemon-runners-and-workspaces.md)
- [10. Security, Formal Verification & Operations](./10-security-verification-and-operations.md)
- [Agent isolation threat model](../security/agent-isolation.md)
