# First run and setup (C9)

First run is a setup page shown before a team's first project, not a dead-end error (the desktop app starts the local Runner itself, so a newcomer only sets up models). Source: `board/first-run-setup.tsx`, `board/first-run-checklist-model.ts`; measured by `e2e/first-run-setup.spec.ts` and `e2e/first-run-checklist.spec.ts`.

## Rules

Scope: `apps/web/src/board/first-run-`, `apps/web/e2e/first-run-`

| Id | Rule | Check |
|---|---|---|
| C9 | First run is a setup page before the first project: two live-status steps (models, confirm settings) that cannot be skipped, plus on a Mac app a skippable third (allow this Mac), closing into the conversation. | G `e2e/first-run-setup.spec.ts` |

Two steps with live status, and a third on a Mac:

1. **Connect models** — the Coordinator needs a provider; a Claude Code sign-in serves tasks only. The provider list sits on the page with no dialog.
2. **Confirm settings** (`确认设置`) — a `模型` group with the Coordinator model only, which saves its rule, and one line saying tasks default to it and frequently used models are added later in settings (the task model row is gone; the Coordinator can run a task on an explicitly requested configured model even if it is not on the `常用模型` list).

3. **Allow this Mac** (`授权这台 Mac`), only in the Mac desktop app and only while Screen Recording or Accessibility is missing: one row per permission (`MacPermissionRows`, the same rows the Runners drawer uses) with what it lets the Coordinator do behind the row's `?` icon tooltip, its state, and `打开系统设置`, which runs the existing `own-computer:guide` bridge call to open the missing System Settings pane. The state polls the same bridge every 2 seconds and flips to `已授权` without a restart. `稍后再说` leaves the step, and `继续` replaces it once both are allowed; either records the step per Mac in the app's data folder (`mac-permissions-step.json`, never on the server), so it is asked once per Mac. An install that already existed before this step shipped is recorded as done at its first launch, so it only keeps the Runners hint. A second Mac that joins a team already set up has no models to connect, so its first window shows this step alone (one step in the rail) before the conversation. Unlike steps 1 and 2 it never blocks creating the first project. A Mac runner started from the command line has no app to ask for permissions and keeps only the Runners hint.

A step finished elsewhere ticks itself. The page fills the window with no sidebar: welcome, step rail, language switch and the ink spiral drawn as far as the open step on one side, the open step on the other; stacked with a two-bar progress below 1024px. With both steps done it closes into the Coordinator conversation, with no create-project call to action. It cannot be skipped, so creating the first project always follows both steps. Once a project exists the composer chip carries the same model check and a Runner going offline. A machine that just enrolled reads `starting` from the machines list and counts as a Runner it already has (`apps/daemon/AGENTS.md`), so a desktop app that starts its own Runner shows no chip during the start; one reported offline again shows the chip at once, with no client-side timer.
