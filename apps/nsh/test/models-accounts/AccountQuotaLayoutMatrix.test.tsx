import { expect, test, type OpenOptions, type StubResponse } from "nsh/test";
import { setLocale, t } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;
type AppHandle = Awaited<ReturnType<typeof open>>;

interface RequestLike {
  method: string;
  url: string;
  body?: string | null;
}

interface TestWindow {
  id: string;
  name?: string;
  durationMs: number;
  usedPercent: number;
  resetsAt: string;
  scope?: { kind: string; name: string };
}

interface TestAccount {
  id: string;
  label: string;
  identity: string;
  state: string;
  usage?: { updatedAt: number; windows: TestWindow[] };
}

const NOW = Date.now();

const TWO_WINDOWS: TestWindow[] = [
  {
    id: "agy-5h",
    durationMs: 18_000_000,
    usedPercent: 35,
    resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
  },
  {
    id: "agy-weekly",
    durationMs: 604_800_000,
    usedPercent: 35,
    resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(),
  },
];

const EXPIRED_FULL: TestWindow[] = [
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
];

const LIVE_FULL: TestWindow[] = [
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
];

function winList(windows: TestWindow[]) {
  return { updatedAt: Date.now(), windows };
}

function baseAccounts(probe: Partial<TestAccount> = {}): TestAccount[] {
  return [
    {
      id: "ag-probe",
      label: "Probe AGY",
      identity: "probe@example.com",
      state: "signed-in",
      ...probe,
    },
    {
      id: "ag-healthy",
      label: "Healthy AGY",
      identity: "healthy@example.com",
      state: "signed-in",
      usage: winList(TWO_WINDOWS),
    },
    {
      id: "ag-expired-lim",
      label: "Resetting AGY",
      identity: "reset@example.com",
      state: "limited",
      usage: winList(EXPIRED_FULL),
    },
    {
      id: "ag-live-limited",
      label: "Limited AGY",
      identity: "limited@example.com",
      state: "limited",
      usage: winList(LIVE_FULL),
    },
    {
      id: "ag-unchecked",
      label: "Unchecked AGY",
      identity: "new@example.com",
      state: "signed-in",
    },
  ];
}

function makeBootstrapWith(accounts: TestAccount[]) {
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
              accounts,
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
                  usage: winList(TWO_WINDOWS),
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

function patchProbeIn(
  bootstrap: ReturnType<typeof makeBootstrapWith>,
  patch: Partial<TestAccount>,
): ReturnType<typeof makeBootstrapWith> {
  return {
    ...bootstrap,
    machines: bootstrap.machines.map((m) =>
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
                  accounts: m.capabilities.accounts.antigravity.accounts.map((a) =>
                    a.id === "ag-probe" ? { ...a, ...patch, usage: patch.usage } : a,
                  ),
                },
              },
            },
          },
    ),
  };
}

async function openApp(network: Network = {}, probe: Partial<TestAccount> = {}) {
  let currentBootstrap = makeBootstrapWith(baseAccounts(probe));
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 900,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: currentBootstrap }),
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
  return {
    app,
    setProbe(patch: Partial<TestAccount>) {
      currentBootstrap = patchProbeIn(currentBootstrap, patch);
    },
    replaceAccounts(accounts: TestAccount[]) {
      currentBootstrap = makeBootstrapWith(accounts);
    },
  };
}

async function openSettingsModels(app: AppHandle) {
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models", { timeout: 15_000 });
  await app.press("settings-nav-models");
  await app.waitUntil(() => app.shows("source-antigravity"), { timeout: 15_000 });
  if (!app.shows("account-m1-ag-probe") && app.shows("source-antigravity")) {
    await app.press("source-antigravity");
  }
  await app.waitFor("account-m1-ag-probe", { timeout: 15_000 });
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

function ensureCalls(app: AppHandle, trigger?: string) {
  return (app.requests() as RequestLike[]).filter((r) => {
    if (r.method !== "POST" || !r.url.includes("accounts/quota/ensure-fresh")) return false;
    if (trigger === undefined) return true;
    try {
      return (JSON.parse(r.body ?? "{}") as { trigger?: string }).trigger === trigger;
    } catch {
      return false;
    }
  });
}

async function clickManualRefresh(app: AppHandle) {
  const beforeManual = ensureCalls(app, "manual_refresh").length;
  await app.press("models-refresh");
  await app.waitUntil(() => ensureCalls(app, "manual_refresh").length > beforeManual, {
    timeout: 15_000,
  });
}

function belowCardIds(app: AppHandle): string[] {
  const probeY = app.layout("account-m1-ag-probe")?.y ?? 0;
  const ids = [
    "account-m1-ag-healthy",
    "account-m1-ag-expired-lim",
    "account-m1-ag-live-limited",
    "account-m1-ag-unchecked",
    "account-m2-ag-m2",
  ];
  const below = ids.filter((id) => {
    const r = app.layout(id);
    return r !== null && r.y > probeY + 5;
  });
  if (below.length < 2) {
    throw new Error(`Expected at least 2 downstream cards below probe, found ${below.length}`);
  }
  return below;
}

async function assertBodyAndSiblingsStableAcross(
  app: AppHandle,
  transition: () => Promise<void>,
  extraBodyChecks?: () => void,
) {
  const beforeBody = app.layout("account-quota-body-ag-probe");
  const beforeCard = app.layout("account-m1-ag-probe");
  const siblingIds = belowCardIds(app);
  let afterBodyH: number | null = null;
  let afterBodyPresent = false;
  try {
    await assertStableAcrossTransition(
      app,
      {
        siblingTestIds: siblingIds,
        actionButtonTestIds: ["account-menu-ag-probe", "account-use-ag-probe"],
      },
      async () => {
        await transition();
        const afterBody = app.layout("account-quota-body-ag-probe");
        afterBodyPresent = afterBody !== null;
        afterBodyH = afterBody ? afterBody.height : null;
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `LAYOUT_SHIFT_METRICS bodyPresent=${beforeBody !== null}->${afterBodyPresent} ` +
        `bodyH=${beforeBody?.height ?? "null"}->${afterBodyH ?? "null"} ` +
        `cardH=${beforeCard?.height ?? "null"}->${app.layout("account-m1-ag-probe")?.height ?? "null"} :: ${msg}`,
    );
  }
  expect(afterBodyPresent).toBe(true);
  expect(beforeBody).not.toBeNull();
  expect(Math.round(afterBodyH ?? -1)).toBe(Math.round(beforeBody!.height));
  expect(Math.round(app.layout("account-m1-ag-probe")!.height)).toBe(
    Math.round(beforeCard!.height),
  );
  extraBodyChecks?.();
}

test("Layout Resilience: 500, offline-style slow bootstrap and concurrent SSE pushes keep geometry fixed", async () => {
  setLocale("zh-CN");
  let mode: "ok" | "fail500" | "slow" = "ok";
  let slowResolvers: Array<() => void> = [];
  let nextSlowBootstrap: ReturnType<typeof makeBootstrapWith> | null = null;
  let slowCalls = 0;
  const pendingFrames: string[] = [];

  const ctx = await openApp(
    {
      "GET *api/bootstrap": async () => {
        if (mode === "fail500") {
          return { status: 500, body: { error: "internal boom" } };
        }
        if (mode === "slow") {
          const snapshot = nextSlowBootstrap;
          slowCalls += 1;
          await new Promise<void>((resolve) => {
            slowResolvers.push(resolve);
            setTimeout(resolve, 700);
          });
          return { status: 200, body: snapshot ?? makeBootstrapWith(baseAccounts()) };
        }
        return { status: 200, body: makeBootstrapWith(baseAccounts({ usage: winList(TWO_WINDOWS) })) };
      },
      "POST *accounts/quota/ensure-fresh": () => {
        if (mode === "fail500") {
          return { status: 500, body: { error: "ensure failed" } };
        }
        return { status: 202, body: { ok: true, dispatched: 1, machineIds: ["m1"] } };
      },
      "POST *api/auth/stream-ticket*": {
        status: 200,
        body: { ticket: "ticket-resilience", testStreamPath: "/api/test-team-stream" },
      },
      "GET *api/test-team-stream*": (): StubResponse => {
        const next = pendingFrames.shift();
        return next !== undefined
          ? { status: 200, body: { frame: next, nextDelayMs: 40 } }
          : { status: 200, body: { empty: true, nextDelayMs: 60 } };
      },
    },
    { state: "signed-in", usage: winList(TWO_WINDOWS) },
  );
  const app = ctx.app;
  await openSettingsModels(app);
  await app.waitFor("account-quota-body-ag-probe", { timeout: 15_000 });
  await app.waitUntil(() => app.texts().includes(t("accountParts.quotaLeft", { left: "65" })), {
    timeout: 15_000,
  });

  // 1) Both bootstrap and ensure-fresh return 500: cached bars and card positions stay untouched.
  const cardBefore500 = app.layout("account-m1-ag-probe")!;
  const bodyBefore500 = app.layout("account-quota-body-ag-probe")!;
  const sibBefore500 = belowCardIds(app).map((id) => ({ id, y: app.layout(id)!.y }));
  mode = "fail500";
  await app.press("models-refresh");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await app.press("models-refresh");
  await app.waitUntil(
    () => (app.requests() as RequestLike[]).filter((r) => r.method === "POST" && r.url.includes("accounts/quota/ensure-fresh")).length >= 2,
    { timeout: 15_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(Math.round(app.layout("account-m1-ag-probe")!.height)).toBe(Math.round(cardBefore500.height));
  expect(Math.round(app.layout("account-quota-body-ag-probe")!.height)).toBe(Math.round(bodyBefore500.height));
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "65" }));
  for (const s of sibBefore500) {
    expect(Math.abs(app.layout(s.id)!.y - s.y)).toBeLessThanOrEqual(1);
  }

  // 2) Slow network (700ms requests): while refresh is still in flight, server-pushed SSE quota frames
  //    and background refreshes overlap it. Cached bars and every sibling stay fixed mid-flight, and
  //    the landed data keeps the same height.
  mode = "slow";
  nextSlowBootstrap = makeBootstrapWith(
    baseAccounts({ label: "ProbeSlowFinal", state: "signed-in", usage: winList(TWO_WINDOWS) }),
  );
  await assertBodyAndSiblingsStableAcross(app, async () => {
    const refreshBtnBefore = app.layout("models-refresh")!;
    const callsBefore = slowCalls;
    await app.press("models-refresh");
    await app.waitUntil(() => slowCalls > callsBefore, { timeout: 10_000 });

    // Mid-flight: server pushes 3 quota events and bootstrap re-polls fire before slow responses land.
    for (let i = 0; i < 3; i++) {
      pendingFrames.push(JSON.stringify({ type: "machine_quota", machineId: "m1" }));
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    const bodyMid = app.layout("account-quota-body-ag-probe");
    if (!bodyMid || Math.round(bodyMid.height) !== Math.round(bodyBefore500.height)) {
      throw new Error(`mid-flight quota body geometry changed: ${JSON.stringify(bodyMid)}`);
    }
    if (!app.texts().includes(t("accountParts.quotaLeft", { left: "65" }))) {
      throw new Error("mid-flight refresh dropped cached bars");
    }
    const refreshBtnMid = app.layout("models-refresh")!;
    for (const k of ["x", "y", "width", "height"] as const) {
      if (Math.abs(refreshBtnMid[k] - refreshBtnBefore[k]) > 1) {
        throw new Error(`mid-flight models-refresh ${k} changed ${refreshBtnBefore[k]} -> ${refreshBtnMid[k]}`);
      }
    }

    const timer = setInterval(() => {
      for (const r of slowResolvers) r();
    }, 100);
    try {
      for (const r of slowResolvers) r();
      await app.waitUntil(
        () => app.texts().includes("ProbeSlowFinal") && !app.shows("account-quota-syncing-ag-probe"),
        { timeout: 15_000 },
      );
    } finally {
      clearInterval(timer);
    }
    for (const r of slowResolvers) r();
    await new Promise((resolve) => setTimeout(resolve, 400));
    await maybeShoot(app, "7845-layout-resilience-after-slow");
  });
  mode = "ok";
});
