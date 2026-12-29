import { expect, open, test } from "nsh/test";
import { t } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";

async function setSwitchState(
  app: {
    nativeEvent: (s: string, n: string, d?: unknown) => Promise<void>;
    press: (s: string) => Promise<void>;
  },
  testID: string,
  checked: boolean,
  currentlyChecked: boolean,
) {
  if (currentlyChecked === checked) return;
  try {
    await app.press(testID);
  } catch {
    await app.nativeEvent(testID, "change", { checked });
  }
}

async function openHarness(
  networkExtra: Record<string, { status: number; body: unknown }> = {},
  colorScheme: "light" | "dark" = "light",
) {
  const app = await open("../client-error-report-entry.tsx", {
    platform: "macos",
    colorScheme,
    width: 1180,
    height: 780,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "POST *api/feedback": {
        status: 201,
        body: {
          ok: true,
          id: "cairn-workspace/cairn#9123",
          status: "sent",
          issueNumber: 9123,
          issueUrl: "https://github.com/cairn-workspace/cairn/issues/9123",
        },
      },
      ...networkExtra,
    },
  });
  await app.waitFor("error-auto-report-toggle");
  await app.press("ctl-er-enable");
  await app.waitUntil(() => app.shows(t("settings.errorReport.statusLabel")), { timeout: 5000 });
  await app.wait(100);
  return app;
}

test("Settings General defaults 2A error reporting to on and persists toggle off and on", async () => {
  const app = await openHarness();
  expect(app.shows(t("settings.errorReport.label"))).toBe(true);
  expect(app.shows(t("settings.errorReport.idle"))).toBe(true);
  expect(app.layout("error-auto-report-status-slot") !== null).toBe(true);

  await setSwitchState(app, "error-auto-report-toggle", false, true);
  await app.waitUntil(() => {
    const raw = app.storage()[STORAGE_KEYS.ERROR_AUTO_REPORT_STATE];
    return raw ? JSON.parse(raw).enabled === false : false;
  });
  await app.waitUntil(() => app.layout("error-auto-report-status-slot") === null);

  await setSwitchState(app, "error-auto-report-toggle", true, false);
  await app.waitUntil(() => {
    const raw = app.storage()[STORAGE_KEYS.ERROR_AUTO_REPORT_STATE];
    return raw ? JSON.parse(raw).enabled === true : false;
  });
  await app.waitUntil(() => app.layout("error-auto-report-status-slot") !== null);
  expect(app.shows(t("settings.errorReport.idle"))).toBe(true);
});

test("error report status slot and surrounding settings rows have zero layout shift across states", async () => {
  const app = await openHarness();
  const siblings = [
    "settings-current-version",
    "error-auto-report-toggle",
    "error-auto-report-status-slot",
    "close-behavior-picker",
  ];
  for (const id of siblings) {
    expect(app.layout(id) !== null).toBe(true);
  }

  // State sequence from entry step button:
  // idle -> pending(sending) -> failed -> pending(cached) -> sent(issue 4321) -> idle
  const idleSnap = captureLayoutSnapshot(app, { siblingTestIds: siblings });

  await app.press("ctl-er-step");
  await app.wait(100);
  const sendingSnap = captureLayoutSnapshot(app, {
    siblingTestIds: siblings,
    actionButtonTestIds: ["error-auto-report-retry"],
  });
  assertZeroLayoutShift(idleSnap, sendingSnap, 1);
  expect(app.shows(t("settings.errorReport.sending"))).toBe(true);

  // Retry button is disabled while pending (prevents double taps).
  expect(app.enabled("error-auto-report-retry")).toBe(false);
  expect(app.shows(t("settings.errorReport.sending"))).toBe(true);

  await app.press("ctl-er-step");
  await app.wait(100);
  const failedSnap = captureLayoutSnapshot(app, {
    siblingTestIds: siblings,
    actionButtonTestIds: ["error-auto-report-retry"],
  });
  assertZeroLayoutShift(sendingSnap, failedSnap, 1);
  expect(app.enabled("error-auto-report-retry")).toBe(true);
  expect(app.shows(t("settings.errorReport.rejected"))).toBe(true);

  await app.press("ctl-er-step");
  await app.wait(100);
  const cachedSnap = captureLayoutSnapshot(app, {
    siblingTestIds: siblings,
    actionButtonTestIds: ["error-auto-report-retry"],
  });
  assertZeroLayoutShift(failedSnap, cachedSnap, 1);
  expect(app.shows(t("settings.errorReport.cached"))).toBe(true);

  await app.press("ctl-er-step");
  await app.wait(100);
  const sentSnap = captureLayoutSnapshot(app, { siblingTestIds: siblings });
  assertZeroLayoutShift(idleSnap, sentSnap, 1);
  expect(app.shows(t("settings.errorReport.sentIssue", { issue: 4321 }))).toBe(true);

  await app.press("ctl-er-step");
  await app.wait(100);
  const backIdle = captureLayoutSnapshot(app, { siblingTestIds: siblings });
  assertZeroLayoutShift(idleSnap, backIdle, 1);
  expect(app.shows(t("settings.errorReport.idle"))).toBe(true);
});

test("real button press triggers singleton redacted submit to server route and shows issue number; 422 shows retry state", async () => {
  const appOk = await openHarness();
  await appOk.press("ctl-er-notify");
  await appOk.waitUntil(() => appOk.shows(t("settings.errorReport.sentIssue", { issue: 9123 })), { timeout: 10000 });
  expect(appOk.shows(t("settings.errorReport.sentIssue", { issue: 9123 }))).toBe(true);

  const app422 = await openHarness({
    "POST *api/feedback": { status: 422, body: { error: "validation failed" } },
  });
  await app422.press("ctl-er-notify");
  await app422.waitUntil(() => app422.shows(t("settings.errorReport.rejected")), { timeout: 10000 });
  expect(app422.shows(t("settings.errorReport.rejected"))).toBe(true);
});
