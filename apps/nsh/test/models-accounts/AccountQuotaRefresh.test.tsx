import { type OpenOptions, expect, test } from "nsh/test";
import { setLocale, t } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";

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
      id: "agy-live-5h",
      durationMs: 18_000_000,
      usedPercent: 100,
      resetsAt: new Date(NOW + 3 * 3_600_000).toISOString(),
    },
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
  const app = await open("../../App.tsx", {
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

function near(a: number, b: number, tolerance = 1) {
  expect(Math.abs(a - b)).toBeLessThanOrEqual(tolerance);
}

test("ModelsSection removes icon rows, uses inline exhausted badge and fixed-height syncing loading block", async () => {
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

  expect(app.shows("account-quota-syncing-ag-healthy")).toBe(false);
  expect(app.shows("account-quota-syncing-ag-live-limited")).toBe(false);
  expect(app.shows("account-quota-syncing-ag-unchecked")).toBe(true);
  expect(app.shows("spinner")).toBe(true);

  expect(app.shows("account-status-tag-ag-live-limited")).toBe(true);
  expect(app.shows("account-status-tag-ag-expired-lim")).toBe(false);
  expect(app.shows("account-status-tag-ag-healthy")).toBe(false);
  expect(app.texts().filter((x) => x === t("libAccounts.state.limited")).length).toBe(1);
  expect(app.texts().some((x) => x === t("sidebar.signedIn"))).toBe(false);
  expect(app.texts()).toContain(t("accountParts.quotaSyncing"));
  expect(app.texts()).toContain("reset@example.com");
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "65" }));

  const bodyHealthy = app.layout("account-quota-body-ag-healthy")!;
  const bodySyncing = app.layout("account-quota-body-ag-expired-lim")!;
  const bodyLimited = app.layout("account-quota-body-ag-live-limited")!;
  near(bodySyncing.height, bodyHealthy.height);
  near(bodyLimited.height, bodyHealthy.height);
  expect(bodySyncing.height).toBeGreaterThan(35);

  const cardHealthy = app.layout("account-m1-ag-healthy")!;
  const cardSyncing = app.layout("account-m1-ag-expired-lim")!;
  const cardLimited = app.layout("account-m1-ag-live-limited")!;
  near(cardSyncing.height, cardHealthy.height);
  near(cardLimited.height, cardHealthy.height);

  const tagRect = app.layout("account-status-tag-ag-live-limited")!;
  const nameRect = app.layout("account-name-ag-live-limited")!;
  expect(tagRect.y).toBeLessThan(bodyLimited.y);
  near(tagRect.y, nameRect.y, 10);

  await app.waitUntil(() => ensureCalls(app).length >= 1);
  expect(ensureCalls(app, "panel_open").length).toBe(1);

  await app.press("settings-nav-general");
  await app.press("settings-nav-models");
  await app.waitFor("account-quota-syncing-ag-expired-lim");
  expect(ensureCalls(app, "panel_open").length).toBe(1);

  await app.press("models-refresh");
  await app.waitUntil(() => ensureCalls(app, "manual_refresh").length >= 1);

  await maybeShoot(app, "7845-models-quota-v2");
});

test("Sidebar device drill-down targets only that machine, drops 已登录 subtitle, and keeps row heights stable", async () => {
  setLocale("zh-CN");
  const app = await openApp();
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list");
  await app.press("place-option-m1");
  await app.waitFor("place-popover-accounts");
  await app.waitUntil(() => app.texts().includes("reset@example.com"));
  await app.waitFor("sidebar-account-btn-ag-expired-lim");

  await app.waitUntil(() => scopedMachineIds(app).length >= 1);
  const scopes = scopedMachineIds(app);
  expect(scopes.some((ids) => ids.length === 1 && ids[0] === "m1")).toBe(true);
  expect(scopes.every((ids) => !ids.includes("m2"))).toBe(true);

  expect(app.shows("account-quota-refresh-ag-expired-lim")).toBe(false);
  const texts = app.texts();
  expect(texts.some((x) => x === t("sidebar.signedIn"))).toBe(false);
  expect(texts.some((x) => x === t("sidebar.accountFallback"))).toBe(false);
  expect(texts.filter((x) => x === t("libAccounts.state.limited")).length).toBe(1);
  expect(app.shows("account-status-tag-ag-live-limited")).toBe(true);
  expect(app.shows("account-status-tag-ag-expired-lim")).toBe(false);

  expect(app.shows("account-quota-syncing-ag-expired-lim")).toBe(true);
  expect(app.shows("account-quota-syncing-ag-unchecked")).toBe(true);

  const btnHealthy = app.layout("sidebar-account-btn-ag-healthy")!;
  const btnSyncing = app.layout("sidebar-account-btn-ag-expired-lim")!;
  const btnLimited = app.layout("sidebar-account-btn-ag-live-limited")!;
  near(btnSyncing.height, btnHealthy.height);
  near(btnLimited.height, btnHealthy.height);

  const quotaHealthy = app.layout("sidebar-account-quota-ag-healthy")!;
  const quotaSyncing = app.layout("sidebar-account-quota-ag-expired-lim")!;
  const quotaLimited = app.layout("sidebar-account-quota-ag-live-limited")!;
  near(quotaSyncing.height, quotaHealthy.height);
  near(quotaLimited.height, quotaHealthy.height);

  const popWinIds = app.windowIds().filter((id) => id !== "main");
  await maybeShoot(popWinIds.length > 0 ? app.window(popWinIds[0]!) : app, "7845-sidebar-quota-v2");
});

test("Switching between syncing, loaded quota and exhausted badge never shifts downstream cards", async () => {
  setLocale("zh-CN");
  let currentBootstrap = makeBootstrap();
  const app = await openApp({
    "GET *api/bootstrap": () => ({ status: 200, body: currentBootstrap }),
  });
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
  await app.waitFor("account-quota-syncing-ag-unchecked");
  await app.waitFor("account-use-ag-live-limited");

  type AgAccount = (typeof currentBootstrap.machines)[number]["capabilities"]["accounts"]["antigravity"]["accounts"][number];
  const patchAccounts = (fn: (a: AgAccount) => AgAccount) => {
    currentBootstrap = {
      ...currentBootstrap,
      machines: currentBootstrap.machines.map((m) =>
        m.id !== "m1"
          ? m
          : {
              ...m,
              capabilities: {
                ...m.capabilities,
                accounts: {
                  ...m.capabilities.accounts,
                  antigravity: {
                    ...m.capabilities.accounts.antigravity,
                    accounts: m.capabilities.accounts.antigravity.accounts.map((a) => fn(a)),
                  },
                },
              },
            },
      ),
    };
  };
  const clickRefreshAndSettle = async (ready: () => boolean) => {
    const manualBefore = ensureCalls(app, "manual_refresh").length;
    await app.press("models-refresh");
    await app.waitUntil(() => ensureCalls(app, "manual_refresh").length > manualBefore);
    await app.waitUntil(ready);
  };

  await assertStableAcrossTransition(
    app,
    {
      siblingTestIds: ["account-m1-ag-live-limited", "account-m1-ag-unchecked", "account-m2-ag-m2"],
      actionButtonTestIds: ["account-use-ag-live-limited"],
      tolerancePx: 1,
    },
    async () => {
      patchAccounts((a) => (a.id === "ag-expired-lim" ? { ...a, state: "signed-in", usage: HEALTHY_USAGE } : a));
      await clickRefreshAndSettle(() => !app.shows("account-quota-syncing-ag-expired-lim"));
    },
  );
  near(app.layout("account-quota-body-ag-expired-lim")!.height, app.layout("account-quota-body-ag-healthy")!.height);

  await assertStableAcrossTransition(
    app,
    {
      siblingTestIds: ["account-m1-ag-expired-lim", "account-m1-ag-live-limited", "account-m1-ag-unchecked"],
      actionButtonTestIds: ["account-menu-ag-healthy", "account-use-ag-expired-lim"],
      tolerancePx: 1,
    },
    async () => {
      patchAccounts((a) => (a.id === "ag-healthy" ? { ...a, state: "limited", usage: LIVE_FULL_USAGE } : a));
      await clickRefreshAndSettle(() => app.shows("account-status-tag-ag-healthy"));
    },
  );

  await assertStableAcrossTransition(
    app,
    {
      siblingTestIds: ["account-m1-ag-unchecked", "account-m2-ag-m2"],
      actionButtonTestIds: ["account-use-ag-live-limited"],
      tolerancePx: 1,
    },
    async () => {
      patchAccounts((a) => (a.id === "ag-live-limited" ? { ...a, state: "limited", usage: EXPIRED_FULL_USAGE } : a));
      await clickRefreshAndSettle(
        () => app.shows("account-quota-syncing-ag-live-limited") && !app.shows("account-status-tag-ag-live-limited"),
      );
    },
  );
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
