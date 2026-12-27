# cairn verification feature map

Use the feature notes in this directory to map a server feature to its reach steps and recipe. After adding or editing a feature, update `features/` and `../vp-registry.json` together.

For the native client (`apps/nsh`) the map is `node scripts/testing/nsh-feature-map.mjs list`; `show <id>` gives the steps and `shots <id>` a picture from the real macOS host. The notes below cover the server.

## Driving conventions

- Single entry: `node scripts/testing/verify-cairn/scripts/vp.mjs drive <feature> [case]` (`vp.mjs list [feature]` lists cases and preconditions).
- `launch.mjs` allocates a free server port in `<worktree>/.claude/verify-run/ports.json` and creates a fresh DB. After server edits run `vp.mjs cleanup`, then `vp.mjs launch`.
- Register new probes in `../vp-registry.json` by feature name (never by ticket); `scripts/vp-registry-gate.mjs` enforces that every recipe lists a registered `vp.mjs drive` command when it has active cases.
- Keep evidence under the main checkout's gitignored `.claude/verify-evidence/`; never commit evidence.

## Feature entry contract

Each feature file uses an H1 title, a user-perspective summary, and four H2 sections in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`.

## Features

- [Native client (apps/nsh)](./nsh-native.md): live-stack `nsh test --target macos` verification with `testID` selectors and real AppKit Light-mode screenshots.
- [GitHub emulator](./github-emulator.md): PR-watch poller, checks, review feedback and merge over loopback HTTP.
- [GitHub auth emulator](./github-auth-emulator.md): device sign-in, profile adoption, refresh and revocation over loopback HTTP.
- [API evidence card](./api-evidence-card.md): live-stack driver for backend proof cards.
- [Skill import channel](./skill-import.md): skill import, refresh, and `skill-sources.json`.
- [Agent passages](./agent-passages.md): local isolated stack health and top-journeys probes via `scripts/ops/verify/agent-passage.mjs`.
