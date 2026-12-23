# cairn verification feature map

Use the feature notes in this directory to map a screen or route to its reach steps and recipe. After adding or editing a feature, update `features/` and `../vp-registry.json` together.

For the native client (`apps/nsh`) the map is `node scripts/testing/nsh-feature-map.mjs list`; `show <id>` gives the steps and `shots <id>` a picture from the real macOS host. The notes below cover the web client and the server.

## Driving conventions

- Single entry: `node .claude/skills/verify-cairn/scripts/vp.mjs drive <feature> [case]` (`vp.mjs list [feature]` lists cases and preconditions).
- Live surface only (no `?scenario=`). `launch.mjs` allocates ephemeral ports in `<worktree>/.claude/verify-run/ports.json` and creates a fresh DB; worktrees under `.claude/worktrees/` require `vp.mjs cleanup && vp.mjs launch` after code edits because Vite ignores `**/.claude/**`.
- Register new probes in `../vp-registry.json` by feature name (never by ticket); `scripts/vp-registry-gate.mjs` enforces that every recipe lists a registered `vp.mjs drive` command when it has active cases.
- Keep evidence under the main checkout's gitignored `.claude/verify-evidence/`; never commit evidence.

## Feature entry contract

Each feature file uses an H1 title, a user-perspective summary, and four H2 sections in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`.

## Features

- [GitHub emulator](./github-emulator.md): PR-watch poller, checks, review feedback and merge over loopback HTTP.
- [GitHub auth emulator](./github-auth-emulator.md): device sign-in, profile adoption, refresh and revocation over loopback HTTP.
- [New task (workbench)](./board-new-task.md): home task sections, new-task dialog, automatic default project creation, persistence truth.
- [API evidence card](./api-evidence-card.md): live-stack driver for backend proof cards.
- [Search](./search.md): sidebar search panel and matching task rows.
- [Theme](./theme.md): `cairn-theme` light/dark persistence.
- [AI review launch (detail page)](./review-modal.md): empty-review verification notes.
- [Attachments (composer + new task)](./attachments.md): three-step upload flow and `attachment:` token injection.
- [Detail page 3-pane structure and right-pane views](./detail-right-pane.md): layout geometry and document/branches/token/history views.
- [Failure-surface send (detail page composer)](./failed-send.md): restarting a failed task with feedback.
- [Local-repo projects and GitHub connection (server API)](./local-repo-api.md): local repo three-state validation and GitHub connection status.
- [New project form (web surface)](./project-new-form.md): GitHub/local creation menu, name backfill, validation errors.
- [GitHub connection auth + repo picker](./github-oauth-picker.md): auth flow, repo picker, and manual fallback.
- [Local-project daemon execution surface](./local-daemon-executor.md): hardlink mirror clone, conv-branch push-back, per-step token env, unreachable fail-loud.
- [Model-service runtime tabs (providers page)](./providers-tabs.md): pi/Claude Code tabs, `?runtime=` sync, custom provider models.
- [Machines page local row + brand mark + shell switch](./machines-local-row.md): pinned local runner row, runtime marks, shell toggle.
- [Add-provider picker dialog](./provider-picker.md): provider catalog search, OAuth/API-key/custom forms.
- [Skill import channel](./skill-import.md): skill import, refresh, and `skill-sources.json`.
- [Hotkey group](./hotkeys.md): `C` new-task shortcut, `⌘J` Coordinator focus.
- [Chief segment-row sealing](./chief-segments.md): write-side segment sealing into transcript rows.
- [Agent passages](./agent-passages.md): local/prod health and top-journeys probes via `scripts/ops/verify/agent-passage.mjs`.
