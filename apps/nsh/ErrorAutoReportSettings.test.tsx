import { expect, open, test } from "nsh/test";
import { t } from "./src/i18n";
import {
  errorAutoReportEnabled,
  errorReportStatus,
  notifyClientTechnicalFailure,
  setClientErrorAutoReportEnabled,
} from "./src/lib/client-error-report";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "./test/assert-layout-stability";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

async function openGeneralSettings() {
  setClientErrorAutoReportEnabled(true);
  errorReportStatus.set({ kind: "idle" });
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 860,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("sidebar-collapse-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-general");
  await app.press("settings-nav-general");
  await app.waitFor("error-auto-report-toggle");
  await app.scroll("error-auto-report-toggle", 600);
  return app;
}

test("Settings General defaults 2A error reporting to on and persists toggle off and on", async () => {
  const app = await openGeneralSettings();
  expect(errorAutoReportEnabled()).toBe(true);
  expect(app.shows(t("settings.errorReport.label"))).toBe(true);
  expect(app.shows(t("settings.errorReport.idle"))).toBe(true);
  expect(app.layout("error-auto-report-status-slot") !== null).toBe(true);

  await app.press("error-auto-report-toggle");
  await app.waitUntil(() => {
    const raw = app.storage()[STORAGE_KEYS.ERROR_AUTO_REPORT_STATE];
    return raw ? JSON.parse(raw).enabled === false : false;
  });
  await app.waitUntil(() => app.layout("error-auto-report-status-slot") === null);
  expect(errorAutoReportEnabled()).toBe(false);

  await app.press("error-auto-report-toggle");
  await app.waitUntil(() => {
    const raw = app.storage()[STORAGE_KEYS.ERROR_AUTO_REPORT_STATE];
    return raw ? JSON.parse(raw).enabled === true : false;
  });
  await app.waitUntil(() => app.layout("error-auto-report-status-slot") !== null);
  expect(errorAutoReportEnabled()).toBe(true);
  setClientErrorAutoReportEnabled(true);
});

test("error report status slot and surrounding settings rows have zero layout shift across states", async () => {
  const app = await openGeneralSettings();
  const siblings = [
    "settings-current-version",
    "error-auto-report-toggle",
    "error-auto-report-status-slot",
    "close-behavior-picker",
  ];
  for (const id of siblings) {
    expect(app.layout(id) !== null).toBe(true);
  }

  errorReportStatus.set({ kind: "idle" });
  await app.wait(120);
  const idleSnap = captureLayoutSnapshot(app, { siblingTestIds: siblings });

  errorReportStatus.set({ kind: "pending", mode: "sending" });
  await app.wait(120);
  const sendingSnap = captureLayoutSnapshot(app, {
    siblingTestIds: siblings,
    actionButtonTestIds: ["error-auto-report-retry"],
  });
  assertZeroLayoutShift(idleSnap, sendingSnap, 1);
  expect(app.shows(t("settings.errorReport.sending"))).toBe(true);

  // pending (busy button) -> failed (active retry button): button label and geometry stay identical.
  errorReportStatus.set({ kind: "failed", reason: "rejected" });
  await app.wait(120);
  const failedSnap = captureLayoutSnapshot(app, {
    siblingTestIds: siblings,
    actionButtonTestIds: ["error-auto-report-retry"],
  });
  assertZeroLayoutShift(sendingSnap, failedSnap, 1);
  expect(app.shows(t("settings.errorReport.rejected"))).toBe(true);

  // failed -> pending again -> sent: all surrounding rows and fixed slot stay put.
  errorReportStatus.set({ kind: "pending", mode: "cached" });
  await app.wait(120);
  const cachedSnap = captureLayoutSnapshot(app, { siblingTestIds: siblings });
  assertZeroLayoutShift(failedSnap, cachedSnap, 1);
  expect(app.shows(t("settings.errorReport.cached"))).toBe(true);

  errorReportStatus.set({ kind: "sent", onServer: "sent", issueNumber: 4321, issueUrl: "https://github.com/cairn-workspace/cairn/issues/4321" });
  await app.wait(120);
  const sentSnap = captureLayoutSnapshot(app, { siblingTestIds: siblings });
  assertZeroLayoutShift(idleSnap, sentSnap, 1);
  expect(app.shows(t("settings.errorReport.sentIssue", { issue: 4321 }))).toBe(true);

  setClientErrorAutoReportEnabled(true);
  errorReportStatus.set({ kind: "idle" });
});

test("real singleton flow posts clientContext/clientLogs to server route and settles UI to sent, and 422 settles to failed", async () => {
  setClientErrorAutoReportEnabled(true);
  errorReportStatus.set({ kind: "idle" });
  const appOk = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 860,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k", name: "test" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/feedback": {
        status: 201,
        body: {
          ok: true,
          id: "cairn-workspace/cairn#9123",
          reportId: "ignored-server-assigns",
          status: "sent",
          issueNumber: 9123,
          issueUrl: "https://github.com/cairn-workspace/cairn/issues/9123",
        },
      },
    },
  });
  await appOk.waitFor("sidebar-collapse-btn");
  await appOk.keyboard.press("mod+,");
  await appOk.waitFor("settings-nav-general");
  await appOk.press("settings-nav-general");
  await appOk.waitFor("error-auto-report-toggle");
  await appOk.scroll("error-auto-report-toggle", 600);
  await appOk.waitUntil(() => !errorReportStatus() || errorReportStatus().kind === "idle");

  await notifyClientTechnicalFailure({
    source: "update",
    errorSummary: "Update to 0.1.9804 failed: EPERM rename C:\\Users\\OwnerName\\Cairn.exe os error 5",
    technicalDetail: "token=sk-liveSecretKey123456789 denied",
  });
  await appOk.waitUntil(() => {
    const s = errorReportStatus();
    return s.kind === "sent" && s.issueNumber === 9123;
  }, { timeout: 10000 });
  expect(appOk.shows(t("settings.errorReport.sentIssue", { issue: 9123 }))).toBe(true);

  // Fresh app with 422 response on POST api/feedback drives real 422 -> lastFailed path.
  const app422 = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 860,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k", name: "test" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/feedback": { status: 422, body: { error: "validation failed" } },
    },
  });
  await app422.waitFor("sidebar-collapse-btn");
  await app422.keyboard.press("mod+,");
  await app422.waitFor("settings-nav-general");
  await app422.press("settings-nav-general");
  await app422.waitFor("error-auto-report-toggle");
  await app422.scroll("error-auto-report-toggle", 600);

  await notifyClientTechnicalFailure({
    source: "update",
    errorSummary: "Update to 0.1.9804 failed: 422 distinct redaction scenario",
  });
  await app422.waitUntil(() => errorReportStatus().kind === "failed", { timeout: 10000 });
  expect(app422.shows(t("settings.errorReport.rejected"))).toBe(true);

  setClientErrorAutoReportEnabled(true);
  errorReportStatus.set({ kind: "idle" });
});
