# Native client (apps/nsh)

Live-stack verification for the native `apps/nsh` client against the isolated `verify-cairn` backend (`ports.json`), driving real `testID` selectors via `nsh test --target macos` (without `--foreground`) and capturing real macOS AppKit Light-mode screenshots.

## Sub-features

- `live` connects `apps/nsh/App.tsx` with `network: "live"` to the isolated stack URL from `ports.json`, asserts real `testID` elements (`sidebar`, `nav-coordinator`, `composer-input`, `settings-window`), and captures real native AppKit Light-mode screenshots into the drive's evidence directory.
- `agent-walk` runs against a source-build `--real-agent` stack (`vp.mjs launch --real-agent`, which attaches a local runner using this computer's host login), types a real prompt into `composer-input`, presses `composer-send-btn`, and walks what follows (assistant reply, `work-tool-row` / `work-tool-card`, and `task-group` / `task-pages`), writing `agent-walk-result.json` plus stage screenshots.
- `first-run` starts its own empty server and walks a new user's first ten minutes (`apps/nsh/journeys/first-run.ts`): the guide, a message without a model, a first project, settings, a lost connection, a restart without the server, the connection back. It fails when a step loses the text, the place or the way back. CI walks it headless (`native-client`).

## How to get to it (user POV)

- Driving (`vp.mjs list nsh-native` lists the case):
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive nsh-native live`: run the default Coordinator Light-mode live check against the isolated stack.
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive nsh-native live -- --screens=coordinator,settings`: drive both Coordinator and Settings windows.
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive nsh-native agent-walk -- --send="Check git status and report"`: send a real message in the native window on a `--real-agent` source-build stack and walk the reply, tool calls, and dispatched tasks (pass `--force` because the case spends real-LLM tokens).
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive nsh-native first-run`: no launch needed; one picture per step in real windows.
- Static/mocked page catalog: `node scripts/testing/nsh-feature-map.mjs list|show <id>|shots <id> --light`.
- Windows: the `nsh-windows-look` check of a pull request shows the pages it changes on a real desktop, before and after, with a film. `gh run download <run> -n windows-look`, look at them, put them in the report. Other pages: `gh workflow run nsh-windows-look.yml --ref <branch> -f pages="<id> <id>"`.

## Driving it with verify-cairn

Preconditions:

- `vp.mjs launch` from the worktree holding the change, followed by `doctor.mjs` passing.
- `nsh` CLI installed (`scripts/testing/install-nsh.mjs`).

Options passed after `--`:

- `--target=macos|headless` (defaults to `macos` on macOS, `headless` on Linux). `--foreground` is explicitly rejected so checks never steal desktop focus.
- `--scheme=light|dark` (defaults to `light` for AppKit Light-mode verification).
- `--screens=coordinator,settings` (comma-separated screen IDs from `LIVE_SCREENS`).
- `--send="<message>"` (sends a real message in `composer-input` and walks the live agent response).
- `--walk=reply,tools,tasks` (comma-separated activity stages to record while walking the agent turn).
- `--until=<testID|text:<words>>` (after the turn settles, waits for this, e.g. the card a dispatched task ends with, and takes `agent-until-<scheme>.png`; the window counts as another computer than the runner, so 试用 is not offered).
- `--wait-timeout-ms=120000` (timeout in milliseconds while waiting for the real agent reply and settlement).
- `--dry-run` (prints the resolved stack URL, `nsh` command, and evidence directory without launching `nsh`).

Outputs in the evidence directory: `<screen>-<scheme>.png` (or `agent-after-reply-<scheme>.png` / `agent-settled-<scheme>.png` and `agent-walk-result.json` for `agent-walk`) and `nsh-live-summary.json`.

## Gotchas

- The headless host has no live stream, so only real windows see the connection drop while the app is open; both see the restart without the server.
- Never pass `--foreground` to `nsh test`; background AppKit windows capture real pixels without stealing focus.
- Never verify or screenshot deprecated `apps/web` or fabricate synthetic HTML/JSON summary cards as UI evidence.
- On Linux hosts, `--target=headless` validates live backend bootstrap and `testID` wiring without AppKit screenshot capture; run `--target=macos` on a Mac host for visual AppKit screenshots.
