import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "./test/assert-layout-stability";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

async function maybeShoot(
  target: { screenshot: (path?: string | null) => Promise<Uint8Array> },
  name: string,
) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported")
    ) {
      throw err;
    }
  }
}

function assertCompactSquareButton(
  app: { layout: (selector: string) => { x: number; y: number; width: number; height: number } | null },
  testId: string,
) {
  const rect = app.layout(testId);
  expect(rect).not.toBeNull();
  if (!rect) return;
  expect(rect.width).toBeGreaterThanOrEqual(24);
  expect(rect.width).toBeLessThanOrEqual(32);
  expect(rect.height).toBeGreaterThanOrEqual(24);
  expect(rect.height).toBeLessThanOrEqual(32);
  expect(Math.abs(rect.width - rect.height)).toBeLessThanOrEqual(1);
}

const FRESH_USAGE = {
  updatedAt: Date.UTC(2026, 11, 27, 18, 0, 0),
  windows: [
    {
      usedPercent: 30,
      durationMs: 18_000_000,
      resetsAt: Date.UTC(2026, 11, 27, 23, 0, 0),
      scope: { id: "claude", name: "Claude" },
    },
  ],
};

function makeBootstrap() {
  return {
    teamId: "team-demo",
    teams: [{ id: "team-demo", name: "Demo", automaticAccountSwitching: true }],
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "cairn" }],
    todos: [],
    machines: [
      {
        id: "m1",
        name: "Office Mac mini",
        online: true,
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: "ag-unchecked",
              accounts: [
                { id: "ag-unchecked", label: "Work AGY", identity: "work@example.com", state: "signed-in" },
                { id: "ag-cached", label: "Cached AGY", identity: "cached@example.com", state: "limited", usage: FRESH_USAGE },
              ],
            },
          },
        },
      },
    ],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  };
}

async function openApp(network: Network = {}) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 900,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: makeBootstrap() },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      ...network,
    },
  });
  await app.waitFor("cairn");
  return app;
}

test("ModelsSection renders compact icon refresh button with zero layout shift across idle, pending, error, and success", async () => {
  let attempt = 0;
  const app = await openApp({
    "POST *machines/m1/accounts/antigravity/ag-unchecked/quota/refresh": () => {
      attempt += 1;
      if (attempt === 1) {
        return { status: 200, delay: 1200, body: { ok: false, retainedCache: false, errorCode: "timeout" } };
      }
      return { status: 200, delay: 400, body: { ok: true, retainedCache: false, usage: FRESH_USAGE } };
    },
  });
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("account-quota-unchecked-ag-unchecked");
  expect(app.texts().join(" ")).not.toContain("已达上限");

  const btnIds = ["account-quota-refresh-ag-unchecked", "account-quota-refresh-ag-cached"];
  assertCompactSquareButton(app, btnIds[0]);
  assertCompactSquareButton(app, btnIds[1]);
  const idle = captureLayoutSnapshot(app, { actionButtonTestIds: btnIds });
  const idleH = app.layout(btnIds[0])?.height ?? 0;

  await app.press(btnIds[0]);
  await app.waitFor("account-quota-pending-ag-unchecked");
  expect(app.shows("account-quota-pending-ag-cached")).toBe(false);
  assertZeroLayoutShift(idle, captureLayoutSnapshot(app, { actionButtonTestIds: btnIds }));
  expect(Math.abs((app.layout(btnIds[0])?.height ?? 0) - idleH)).toBeLessThanOrEqual(1);

  let duplicateBlocked = false;
  try {
    await app.press(btnIds[0]);
  } catch {
    duplicateBlocked = true;
  }
  expect(duplicateBlocked).toBe(true);

  await app.waitFor("account-quota-feedback-ag-unchecked-error");
  expect(app.shows("account-quota-feedback-ag-cached-error")).toBe(false);
  assertZeroLayoutShift(idle, captureLayoutSnapshot(app, { actionButtonTestIds: btnIds }));
  expect(Math.abs((app.layout(btnIds[0])?.height ?? 0) - idleH)).toBeLessThanOrEqual(1);

  await app.press("account-quota-feedback-ag-unchecked-error-retry");
  await app.waitFor("toast-banner");
  expect(app.shows("account-quota-success-ag-unchecked")).toBe(false);
  expect(app.shows("account-quota-feedback-ag-unchecked-error")).toBe(false);
  expect(app.texts().join(" ")).toContain("70%");
  await maybeShoot(app, "7762-models-quota-refresh");

  assertZeroLayoutShift(idle, captureLayoutSnapshot(app, { actionButtonTestIds: btnIds }));
  expect(Math.abs((app.layout(btnIds[0])?.height ?? 0) - idleH)).toBeLessThanOrEqual(1);

  const calls = app.requests().filter((r) => r.method === "POST" && r.url.includes("/ag-unchecked/quota/refresh"));
  expect(calls.length).toBe(2);
});

test("ModelsSection keeps cached bars on rate-limited failure and persists inline error until Dismiss", async () => {
  const app = await openApp({
    "POST *machines/m1/accounts/antigravity/ag-cached/quota/refresh": {
      status: 200,
      body: { ok: false, retainedCache: true, errorCode: "rate_limited", usage: FRESH_USAGE },
    },
  });
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("account-quota-refresh-ag-cached");
  assertCompactSquareButton(app, "account-quota-refresh-ag-cached");
  const before = captureLayoutSnapshot(app, { actionButtonTestIds: ["account-quota-refresh-ag-cached"] });
  await app.press("account-quota-refresh-ag-cached");
  await app.waitFor("account-quota-feedback-ag-cached-error");
  expect(app.texts().join(" ")).toContain("70%");
  assertZeroLayoutShift(before, captureLayoutSnapshot(app, { actionButtonTestIds: ["account-quota-refresh-ag-cached"] }));
  await maybeShoot(app, "7762-models-quota-error");

  await app.press("account-quota-feedback-ag-cached-error-dismiss");
  await app.waitUntil(() => !app.shows("account-quota-feedback-ag-cached-error"));
});

test("Sidebar accounts popover renders compact icon refresh button and confirms success with toast", async () => {
  const app = await openApp({
    "POST *machines/m1/accounts/antigravity/ag-unchecked/quota/refresh": {
      status: 200,
      body: { ok: true, retainedCache: false, usage: FRESH_USAGE },
    },
  });
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list");
  await app.press("Office Mac mini");
  await app.waitFor("place-popover-accounts");
  await app.waitFor("account-quota-unchecked-ag-unchecked");
  expect(app.texts().join(" ")).not.toContain("额度用完");
  assertCompactSquareButton(app, "account-quota-refresh-ag-unchecked");
  await app.press("account-quota-refresh-ag-unchecked");
  await app.waitFor("toast-banner");
  expect(app.shows("account-quota-success-ag-unchecked")).toBe(false);
  await maybeShoot(app, "7762-sidebar-quota-refresh");
});
