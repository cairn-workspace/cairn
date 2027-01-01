import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const RUNS = [
  { id: "run-hook", scheduleId: "s-hook", triggerKind: "webhook", status: "failed", error: "HMAC signature mismatch (401)", precheckOutput: null, createdAt: 1_800_000_002_000 },
  { id: "run-yaml", scheduleId: "s-yaml", triggerKind: "schedule", status: "completed", error: null, precheckOutput: null, createdAt: 1_800_000_001_000 },
];

async function startAutomationsApp() {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "rocket", color: "teal", group: null }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/schedules?team=*": {
        status: 200,
        body: [
          {
            id: "s-yaml",
            projectId: "p1",
            todoId: null,
            chiefThreadId: "chief-1",
            kind: "cron",
            cron: "0 9 * * 1-5",
            prompt: "Review nightly CI regressions",
            enabled: true,
            at: null,
            tz: "UTC",
            nextRunAt: Date.now() + 3600_000,
            lastRunAt: null,
            lastRunStatus: null,
            pausedReason: null,
            sourceKind: "repo_yaml",
            sourceFile: ".cairn/triggers/nightly.yml",
            todo: null,
            thread: { title: "cairn", projectName: "cairn" },
          },
          {
            id: "s-hook",
            projectId: "p1",
            todoId: null,
            chiefThreadId: "chief-1",
            kind: "webhook",
            cron: null,
            prompt: "Triage incoming Sentry alert",
            enabled: true,
            at: null,
            tz: "UTC",
            nextRunAt: null,
            lastRunAt: null,
            lastRunStatus: null,
            pausedReason: null,
            webhookToken: "tok_demo_123",
            webhookUrl: "https://cairn.test/api/webhook/schedule/tok_demo_123",
            todo: null,
            thread: { title: "cairn", projectName: "cairn" },
          },
        ],
      },
      "GET *api/schedules/activity*": (req) => {
        const scheduleId = new URL(req.url).searchParams.get("scheduleId");
        return {
          status: 200,
          body: {
            deliveries: [],
            runs: RUNS.filter((run) => run.scheduleId === scheduleId),
          },
        };
      },
      "POST *api/schedules/s-hook/run": {
        status: 200,
        body: { ok: true },
      },
      "POST *api/webhook/schedule/tok_demo_123": {
        status: 200,
        body: { accepted: true, runId: "run-test-1" },
      },
    },
  });
  await app.waitFor("sidebar-usage-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.waitFor("settings-nav-automations");
  await app.press("settings-nav-automations");
  await app.waitFor("settings-automations-section");
  await app.waitFor("automation-row-s-yaml");
  return app;
}

test("the list has no ledger tab and no repo sync, and each automation opens its own runs", async () => {
  const app = await startAutomationsApp();
  expect(app.shows("automations-tab-ledger")).toBe(false);
  expect(app.shows("automations-sync-repo-btn")).toBe(false);

  await app.press("automation-open-s-hook");
  await app.press("automation-page-runs");
  await app.waitFor("automation-run-run-hook");
  expect(app.shows("automation-run-run-yaml")).toBe(false);
  await app.press("automation-run-toggle-run-hook");
  await app.waitFor("automation-run-detail-run-hook");
  expect(app.texts().join(" ")).toContain("HMAC signature mismatch");
  await app.press("automation-page-rule");
  await app.press("automation-webhook-test");
  await app.waitFor("automation-webhook-receipt");
});

test("an automation kept in a repository file opens its runs and nothing to edit", async () => {
  const app = await startAutomationsApp();
  await app.press("automation-open-s-yaml");
  await app.waitFor("automation-run-run-yaml");
  expect(app.shows("automation-run-run-hook")).toBe(false);
  expect(app.shows("automation-prompt")).toBe(false);
  expect(app.shows("automation-sheet-confirm")).toBe(false);
});
