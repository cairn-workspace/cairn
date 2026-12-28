import { type OpenOptions, expect, test } from "nsh/test";
import { setLocale, t } from "./src/i18n";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

interface RequestLike {
  method: string;
  url: string;
  body?: string | null;
}

function ensureCalls(
  app: { requests: () => RequestLike[] },
  trigger?: string,
) {
  return app.requests().filter((r) => {
    if (r.method !== "POST" || !r.url.includes("accounts/quota/ensure-fresh")) return false;
    if (trigger === undefined) return true;
    try {
      return (JSON.parse(r.body ?? "{}") as { trigger?: string }).trigger === trigger;
    } catch {
      return false;
    }
  });
}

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
      !msg.includes("unsupported") &&
      !msg.includes("No such file or directory")
    ) {
      throw err;
    }
  }
}

function scopedMachineIds(app: { requests: () => RequestLike[] }): string[][] {
  const out: string[][] = [];
  for (const r of ensureCalls(app)) {
    try {
      const body = JSON.parse(r.body ?? "{}") as { machineIds?: unknown };
      if (Array.isArray(body.machineIds)) {
        out.push(body.machineIds.map((x) => String(x)));
      }
    } catch {
      // Ignore non-JSON bodies in unrelated traffic.
    }
  }
  return out;
}

const NOW = Date.now();

const HEALTHY_USAGE = {
  updatedAt: NOW,
  windows: [
    {
      id: "agy-5h",
      durationMs: 18_000_000,
      usedPercent: 15,
      resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
    },
    {
      id: "agy-weekly",
      durationMs: 604_800_000,
      usedPercent: 35,
      resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(),
    },
  ],
};

const EXPIRED_FULL_USAGE = {
  updatedAt: NOW - 2 * 3_600_000,
  windows: [
    {
      id: "agy-5h-old",
      durationMs: 18_000_000,
      usedPercent: 100,
      resetsAt: new Date(NOW - 2 * 3_600_000).toISOString(),
    },
    {
      id: "agy-weekly-old",
      durationMs: 604_800_000,
      usedPercent: 100,
      resetsAt: new Date(NOW - 3_600_000).toISOString(),
    },
  ],
};

const LIVE_FULL_USAGE = {
  updatedAt: NOW,
  windows: [
    {
      id: "agy-live-weekly",
      durationMs: 604_800_000,
      usedPercent: 100,
      resetsAt: new Date(NOW + 3 * 86_400_000).toISOString(),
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
              activeAccountId: "ag-healthy",
              accounts: [
                {
                  id: "ag-healthy",
                  label: "Healthy AGY",
                  identity: "healthy@example.com",
                  state: "signed-in",
                  usage: HEALTHY_USAGE,
                },
                {
                  id: "ag-expired-lim",
                  label: "Resetting AGY",
                  identity: "reset@example.com",
                  state: "limited",
                  usage: EXPIRED_FULL_USAGE,
                },
                {
                  id: "ag-live-limited",
                  label: "Limited AGY",
                  identity: "limited@example.com",
                  state: "limited",
                  usage: LIVE_FULL_USAGE,
                },
                {
                  id: "ag-unchecked",
                  label: "Unchecked AGY",
                  identity: "new@example.com",
                  state: "signed-in",
                },
              ],
            },
          },
        },
      },
      {
        id: "m2",
        name: "Studio Mac Pro",
        online: true,
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: "ag-m2",
              accounts: [
                {
                  id: "ag-m2",
                  label: "Studio AGY",
                  identity: "studio@example.com",
                  state: "signed-in",
                },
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
    colorScheme: "light",
    width: 1200,
    height: 900,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": { status: 200, body: makeBootstrap() },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "POST *accounts/quota/ensure-fresh": {
        status: 202,
        body: { ok: true, dispatched: 1, machineIds: ["m1"] },
      },
      "POST *account-logins/refresh*": { status: 200, body: { asked: 1 } },
      "POST *logins*": { status: 200, body: { asked: 1 } },
      ...network,
    },
  });
  await app.waitFor("cairn");
  return app;
}

test("ModelsSection removes manual quota icon rows, shows syncing only for expired cache, and coalesces T1", async () => {
  setLocale("zh-CN");
  const app = await openApp();
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitUntil(
    () => app.shows("account-quota-syncing-ag-expired-lim") || app.shows("source-antigravity"),
  );
  if (!app.shows("account-quota-syncing-ag-expired-lim") && app.shows("source-antigravity")) {
    await app.press("source-antigravity");
  }
  await app.waitFor("account-quota-syncing-ag-expired-lim");
  await app.waitFor("account-m1-ag-expired-lim");

  for (const id of [
    "ag-healthy",
    "ag-expired-lim",
    "ag-live-limited",
    "ag-unchecked",
  ]) {
    expect(app.shows(`account-quota-refresh-${id}`)).toBe(false);
    expect(app.shows(`account-quota-meta-${id}`)).toBe(false);
    expect(app.shows(`account-quota-unchecked-${id}`)).toBe(false);
  }

  const syncingRect = app.layout("account-quota-syncing-ag-expired-lim");
  expect(syncingRect).not.toBeNull();
  expect(Math.abs((syncingRect?.height ?? 0) - 18)).toBeLessThanOrEqual(1);
  expect(app.shows("account-quota-syncing-ag-healthy")).toBe(false);
  expect(app.shows("account-quota-syncing-ag-live-limited")).toBe(false);
  expect(app.texts()).toContain(t("accountParts.quotaSyncing"));
  expect(app.texts()).toContain("reset@example.com");
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "65" }));

  await app.waitUntil(() => ensureCalls(app).length >= 1);
  expect(ensureCalls(app, "panel_open").length).toBe(1);

  await app.press("settings-nav-general");
  await app.press("settings-nav-models");
  await app.waitFor("account-quota-syncing-ag-expired-lim");
  expect(ensureCalls(app, "panel_open").length).toBe(1);

  await app.press("models-refresh");
  await app.waitUntil(() => ensureCalls(app, "manual_refresh").length >= 1);

  await maybeShoot(app, "7845-models-quota");
});

test("Sidebar device drill-down targets only that machine and labels expired-limited as signed in", async () => {
  setLocale("zh-CN");
  const app = await openApp();
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list");
  await app.press("place-option-m1");
  await app.waitFor("place-popover-accounts");
  await app.waitUntil(() => app.texts().includes("reset@example.com"));

  await app.waitUntil(() => scopedMachineIds(app).length >= 1);
  const scopes = scopedMachineIds(app);
  expect(scopes.some((ids) => ids.length === 1 && ids[0] === "m1")).toBe(true);
  expect(scopes.every((ids) => !ids.includes("m2"))).toBe(true);

  expect(app.shows("account-quota-refresh-ag-expired-lim")).toBe(false);
  const texts = app.texts();
  expect(texts.filter((x) => x === t("sidebar.exhausted")).length).toBe(1);
  expect(texts.some((x) => x === t("sidebar.signedIn"))).toBe(true);

  const popWinIds = app.windowIds().filter((id) => id !== "main");
  await maybeShoot(popWinIds.length > 0 ? app.window(popWinIds[0]!) : app, "7845-sidebar-quota");
});

test("Tray popover sends tray_open, shows weekly remaining and syncing without false exhausted labels", async () => {
  setLocale("zh-CN");
  const app = await openApp();
  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-popover");
  await app.waitUntil(() => ensureCalls(app, "tray_open").length >= 1);

  const texts = app.texts();
  expect(texts).toContain(t("trayStatus.weeklyLeft", { pct: "65" }));
  expect(texts).toContain(t("trayStatus.syncing"));
  expect(texts.filter((x) => x === t("trayStatus.limited")).length).toBe(1);

  await app.waitUntil(() => app.windowIds().includes("tray-popover"));
  await maybeShoot(app.window("tray-popover"), "7845-tray-quota");
});
