import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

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
      "GET *api/schedules/activity*": {
        status: 200,
        body: {
          runs: [
            {
              id: "run-1",
              scheduleId: "s-hook",
              triggerKind: "webhook",
              triggerKey: "sentry.alert",
              status: "failed",
              error: "HMAC signature mismatch (401)",
              summary: '{"issue":"CAIRN-91"}',
              createdAt: 1_800_000_002_000,
            },
          ],
          deliveries: [
            {
              id: "del-1",
              source: "github",
              eventType: "workflow_run.completed",
              status: "succeeded",
              scheduleId: "s-yaml",
              payloadSummary: '{"branch":"main"}',
              createdAt: 1_800_000_001_000,
            },
          ],
        },
      },
      "POST *api/projects/p1/triggers/sync": {
        status: 200,
        body: { projectId: "p1", synced: 2, created: 1, updated: 1, disabled: 0, errors: [] },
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
  await app.waitFor("settings-nav-advanced");
  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-automations");
  await app.press("settings-nav-automations");
  await app.waitFor("settings-automations-section");
  await app.waitFor("automation-row-s-yaml");
  return app;
}

test("automations section displays repo YAML badge, syncs from repo, shows run ledger with retry, and tests webhook", async () => {
  const app = await startAutomationsApp();
  expect(app.shows("automation-yaml-badge-s-yaml")).toBe(true);
  expect(app.shows("automation-webhook-badge-s-hook")).toBe(true);

  await app.press("automations-sync-repo-btn");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.includes("/api/projects/p1/triggers/sync")),
  );

  await app.waitFor("toast-banner").catch(() => undefined);
  if (app.shows("toast-close")) await app.press("toast-close >> nth=0");
  await app.waitUntil(() => !app.shows("toast-banner")).catch(() => undefined);
  await app.press("automations-tab-ledger");
  await app.waitFor("automations-ledger-panel");
  await app.waitFor("ledger-row-run-1");
  await app.press("ledger-toggle-run-1");
  await app.waitFor("ledger-detail-run-1");
  await app.screenshot("dist/nsh-screenshots/automations-6830-ledger.png").catch(() => undefined);

  await app.press("ledger-retry-run-1");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.includes("/api/schedules/s-hook/run")),
  );

  await app.press("automations-tab-rules");
  await app.waitFor("automation-row-s-hook");
  await app.press("Triage incoming Sentry alert");
  await app.waitFor("automation-webhook-editor");
  expect(app.shows("automation-webhook-url")).toBe(true);
  await app.press("automation-webhook-test");
  await app.waitFor("automation-webhook-receipt");
  await app.screenshot("dist/nsh-screenshots/automations-6830-webhook.png").catch(() => undefined);
});
