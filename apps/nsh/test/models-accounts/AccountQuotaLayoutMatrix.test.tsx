import { expect, test, type OpenOptions, type StubResponse } from "nsh/test";
import { setLocale, t } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { accountQuotaBodyHeightPx, QUOTA_STACK_GAP_PX } from "../../src/lib/accounts";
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

const FOUR_WINDOWS: TestWindow[] = [
  {
    id: "gemini-5h",
    name: "Gemini Models 5h",
    scope: { kind: "models", name: "Gemini Models" },
    durationMs: 18_000_000,
    usedPercent: 20,
    resetsAt: new Date(NOW + 3 * 3_600_000).toISOString(),
  },
  {
    id: "gemini-weekly",
    name: "Gemini Models weekly",
    scope: { kind: "models", name: "Gemini Models" },
    durationMs: 604_800_000,
    usedPercent: 30,
    resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(),
  },
  {
    id: "3p-5h",
    name: "Claude and GPT models 5h",
    scope: { kind: "models", name: "Claude and GPT models" },
    durationMs: 18_000_000,
    usedPercent: 40,
    resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
  },
  {
    id: "3p-weekly",
    name: "Claude and GPT models weekly",
    scope: { kind: "models", name: "Claude and GPT models" },
    durationMs: 604_800_000,
    usedPercent: 50,
    resetsAt: new Date(NOW + 3 * 86_400_000).toISOString(),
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

test("Layout L1: Antigravity 4-window load never grows card or shifts downstream cards", async () => {
  setLocale("zh-CN");
  const ctx = await openApp({}, { state: "signed-in" });
  const app = ctx.app;
  await openSettingsModels(app);
  await app.waitFor("account-quota-syncing-ag-probe", { timeout: 15_000 });
  await maybeShoot(app, "7845-layout-L1-syncing");

  await assertBodyAndSiblingsStableAcross(app, async () => {
    ctx.setProbe({ label: "ProbeS-loaded-4win", state: "signed-in", usage: winList(FOUR_WINDOWS) });
    await clickManualRefresh(app);
    await app.waitUntil(
      () =>
        app.texts().includes("ProbeS-loaded-4win") &&
        !app.shows("account-quota-syncing-ag-probe") &&
        app.layout("account-quota-body-ag-probe") !== null,
      { timeout: 15_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    await maybeShoot(app, "7845-layout-L1-4win-loaded");
  });

  expect(app.shows("account-quota-syncing-ag-probe")).toBe(false);
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "80" }));
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "70" }));
  // Claude/GPT shared pool (3p) windows must ALSO be directly visible, never hidden behind tooltip.
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "60" }));
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "50" }));
  expect(app.texts()).toContain(`Gemini · ${t("libAccounts.period.fiveHours")}`);
  expect(app.texts()).toContain(`Gemini · ${t("libAccounts.period.weekly")}`);
  expect(app.texts()).toContain(`Claude/GPT · ${t("libAccounts.period.fiveHours")}`);
  expect(app.texts()).toContain(`Claude/GPT · ${t("libAccounts.period.weekly")}`);
});

test("Layout L2: 5h reset boundary dropping from 2 windows to 1 never collapses card height", async () => {
  setLocale("zh-CN");
  const ctx = await openApp({}, { state: "signed-in", usage: winList(TWO_WINDOWS) });
  const app = ctx.app;
  await openSettingsModels(app);
  await app.waitFor("account-quota-body-ag-probe", { timeout: 15_000 });
  expect(app.shows("account-quota-syncing-ag-probe")).toBe(false);
  await maybeShoot(app, "7845-layout-L2-two-windows");

  const expiredFiveHour = TWO_WINDOWS.map((w, idx) =>
    idx === 0
      ? { ...w, usedPercent: 100, resetsAt: new Date(Date.now() - 60_000).toISOString() }
      : { ...w },
  );

  await assertBodyAndSiblingsStableAcross(app, async () => {
    ctx.setProbe({ label: "ProbeS-partial-1win", state: "limited", usage: winList(expiredFiveHour) });
    await clickManualRefresh(app);
    await app.waitUntil(
      () =>
        app.texts().includes("ProbeS-partial-1win") &&
        app.shows("account-status-tag-ag-probe") === false,
      { timeout: 15_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    await maybeShoot(app, "7845-layout-L2-partial-loaded");
  });

  // Weekly line (65% remaining) stays visible instead of disappearing into a skeleton.
  expect(app.texts()).toContain(t("accountParts.quotaLeft", { left: "65" }));
});

test("Layout L3: auth trouble (expired / needs-sign-in) never unmounts body or collapses slot", async () => {
  setLocale("zh-CN");
  const ctx = await openApp({}, { state: "signed-in" });
  const app = ctx.app;
  await openSettingsModels(app);
  await app.waitFor("account-quota-body-ag-probe", { timeout: 15_000 });

  await assertBodyAndSiblingsStableAcross(app, async () => {
    ctx.setProbe({ label: "ProbeS-auth-expired", state: "expired", usage: winList(EXPIRED_FULL) });
    await clickManualRefresh(app);
    await app.waitUntil(
      () =>
        app.texts().includes("ProbeS-auth-expired") &&
        app.shows("account-status-tag-ag-probe") &&
        !app.shows("account-quota-syncing-ag-probe"),
      { timeout: 15_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await maybeShoot(app, "7845-layout-L3-auth-expired");
  });
  expect(app.texts()).toContain(t("libAccounts.state.expired"));

  await assertBodyAndSiblingsStableAcross(app, async () => {
    ctx.setProbe({ label: "ProbeS-auth-needs", state: "needs-sign-in" });
    await clickManualRefresh(app);
    await app.waitUntil(
      () =>
        app.texts().includes("ProbeS-auth-needs") &&
        app.shows("account-status-tag-ag-probe"),
      { timeout: 15_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(app.texts()).toContain(t("libAccounts.state.needsSignIn"));
});

interface MatrixState {
  name: string;
  patch: Partial<TestAccount>;
  tagVisible: boolean;
  tagText: string | null;
  syncingVisible: boolean;
}

const EXPECTED_AGY_BODY_H = accountQuotaBodyHeightPx(4, QUOTA_STACK_GAP_PX);

const MATRIX_STATES: MatrixState[] = [
  {
    name: "syncing-empty",
    patch: { state: "signed-in" },
    tagVisible: false,
    tagText: null,
    syncingVisible: true,
  },
  {
    name: "syncing-expired-cache",
    patch: { state: "limited", usage: winList(EXPIRED_FULL) },
    tagVisible: false,
    tagText: null,
    syncingVisible: true,
  },
  {
    name: "healthy-2win",
    patch: { state: "signed-in", usage: winList(TWO_WINDOWS) },
    tagVisible: false,
    tagText: null,
    syncingVisible: false,
  },
  {
    name: "healthy-4win",
    patch: { state: "signed-in", usage: winList(FOUR_WINDOWS) },
    tagVisible: false,
    tagText: null,
    syncingVisible: false,
  },
  {
    name: "partial-1win",
    patch: {
      state: "limited",
      usage: winList(
        TWO_WINDOWS.map((w, idx) =>
          idx === 0
            ? { ...w, usedPercent: 100, resetsAt: new Date(Date.now() - 120_000).toISOString() }
            : { ...w },
        ),
      ),
    },
    tagVisible: false,
    tagText: null,
    syncingVisible: false,
  },
  {
    name: "exhausted-2win",
    patch: { state: "limited", usage: winList(LIVE_FULL) },
    tagVisible: true,
    tagText: t("libAccounts.state.limited"),
    syncingVisible: false,
  },
  {
    name: "auth-expired",
    patch: { state: "expired", usage: winList(EXPIRED_FULL) },
    tagVisible: true,
    tagText: t("libAccounts.state.expired"),
    syncingVisible: false,
  },
  {
    name: "auth-needs-sign-in",
    patch: { state: "needs-sign-in" },
    tagVisible: true,
    tagText: t("libAccounts.state.needsSignIn"),
    syncingVisible: false,
  },
  {
    name: "unknown-no-usage",
    patch: { state: "unknown" },
    tagVisible: false,
    tagText: null,
    syncingVisible: true,
  },
];

for (let fromIdx = 0; fromIdx < MATRIX_STATES.length; fromIdx++) {
  const fromState = MATRIX_STATES[fromIdx]!;
  test(`Layout Matrix from[${fromIdx} ${fromState.name}] to all 9 states keeps fixed slot geometry`, async () => {
    setLocale("zh-CN");
    const ctx = await openApp({}, { label: `MP${fromIdx}`, ...fromState.patch });
    const app = ctx.app;
    await openSettingsModels(app);
    await app.waitFor("account-m1-ag-probe", { timeout: 15_000 });
    await app.waitUntil(() => app.texts().includes(`MP${fromIdx}`), { timeout: 15_000 });
    await new Promise((resolve) => setTimeout(resolve, 250));

    const EXPECTED_BODY_H = EXPECTED_AGY_BODY_H;
    const initialCard = app.layout("account-m1-ag-probe");
    if (!initialCard) throw new Error("initial probe card not mounted");
    const refCardH = initialCard.height;
    let completed = 0;
    let maxObservedBodyDelta = 0;
    const failures: string[] = [];

    for (const toIdx of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
      const target = MATRIX_STATES[toIdx]!;
      const siblingsBefore = belowCardIds(app).map((id) => ({
        id,
        rect: app.layout(id)!,
      }));
      const cardBefore = app.layout("account-m1-ag-probe");

      try {
        await assertStableAcrossTransition(
          app,
          {
            siblingTestIds: siblingsBefore.map((s) => s.id),
            actionButtonTestIds: ["account-menu-ag-probe", "account-use-ag-probe"],
          },
          async () => {
            ctx.setProbe({ ...target.patch, label: `MP${toIdx}` });
            await clickManualRefresh(app);
            await app.waitUntil(
              () =>
                app.texts().includes(`MP${toIdx}`) &&
                app.shows("account-status-tag-ag-probe") === target.tagVisible &&
                (target.tagText === null || app.texts().includes(target.tagText)) &&
                (toIdx === 8 || app.shows("account-quota-syncing-ag-probe") === target.syncingVisible),
              { timeout: 15_000 },
            );
            await new Promise((resolve) => setTimeout(resolve, 350));
          },
        );
        const bodyAfter = app.layout("account-quota-body-ag-probe");
        if (!bodyAfter) {
          throw new Error(`account-quota-body-ag-probe unmounted after transition to ${target.name}`);
        }
        const bodyDelta = Math.abs(bodyAfter.height - EXPECTED_BODY_H);
        maxObservedBodyDelta = Math.max(maxObservedBodyDelta, bodyDelta);
        if (bodyDelta > 1) {
          throw new Error(
            `body height ${bodyAfter.height} != expected ${EXPECTED_BODY_H} on ${target.name}`,
          );
        }
        const cardAfter = app.layout("account-m1-ag-probe");
        if (!cardAfter || Math.abs(cardAfter.height - refCardH) > 1) {
          throw new Error(
            `card height changed on ${target.name}: ${cardBefore?.height} -> ${cardAfter?.height} (ref ${refCardH})`,
          );
        }
        if (app.shows("account-quota-syncing-ag-probe") !== target.syncingVisible) {
          throw new Error(`syncing visibility mismatch in state ${target.name}`);
        }
        for (const s of siblingsBefore) {
          const after = app.layout(s.id);
          if (!after || Math.abs(after.y - s.rect.y) > 1) {
            throw new Error(`sibling ${s.id} shifted y ${s.rect.y} -> ${after?.y}`);
          }
        }
        completed += 1;
      } catch (err) {
        failures.push(
          `${fromState.name} -> ${target.name}: ${(err instanceof Error ? err.message : String(err)).replace(/\n/g, " | ").slice(0, 260)}`,
        );
      }
    }

    console.log(
      "LAYOUT_MATRIX_METRICS " +
        JSON.stringify({
          fromState: fromState.name,
          checkedTransitions: completed,
          totalTransitions: 9,
          maxObservedBodyDelta,
          failures: failures.slice(0, 4),
        }),
    );
    if (failures.length > 0) {
      throw new Error(
        `Matrix from ${fromState.name} had ${failures.length}/9 failing transitions:\n${failures.join("\n")}`,
      );
    }
    expect(completed).toBe(9);
  });
}

async function runSidebarStreamScenario(
  initialProbe: Partial<TestAccount>,
  target: Partial<TestAccount>,
  isSettled: (app: AppHandle) => boolean,
  shotName: string,
) {
  const pendingFrames: string[] = [];
  const ctx = await openApp(
    {
      "POST *api/auth/stream-ticket*": {
        status: 200,
        body: { ticket: "ticket-sidebar", testStreamPath: "/api/test-team-stream" },
      },
      "GET *api/test-team-stream*": (): StubResponse => {
        const next = pendingFrames.shift();
        return next !== undefined
          ? { status: 200, body: { frame: next, nextDelayMs: 40 } }
          : { status: 200, body: { empty: true, nextDelayMs: 60 } };
      },
    },
    initialProbe,
  );
  const app = ctx.app;
  await app.waitFor("place-menu-trigger", { timeout: 15_000 });
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list", { timeout: 15_000 });
  await app.press("place-option-m1");
  await app.waitFor("place-popover-accounts", { timeout: 15_000 });
  await app.waitUntil(
    () => app.texts().includes("probe@example.com") && app.shows("sidebar-account-quota-ag-probe"),
    { timeout: 15_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 350));

  const probeBtn = app.layout("sidebar-account-btn-ag-probe")!;
  const siblingIds = [
    "sidebar-account-btn-ag-healthy",
    "sidebar-account-btn-ag-expired-lim",
    "sidebar-account-btn-ag-live-limited",
    "sidebar-account-btn-ag-unchecked",
  ].filter((id) => {
    const r = app.layout(id);
    return r !== null && r.y > probeBtn.y + 5;
  });
  expect(siblingIds.length).toBeGreaterThanOrEqual(1);

  const refQuotaH = app.layout("sidebar-account-quota-ag-healthy")?.height;
  expect(refQuotaH).toBeDefined();

  let quotaAfterH: number | null = null;
  try {
    await assertStableAcrossTransition(
      app,
      { siblingTestIds: siblingIds, actionButtonTestIds: ["sidebar-account-btn-ag-probe"] },
      async () => {
        ctx.setProbe(target);
        pendingFrames.push(JSON.stringify({ type: "machine_quota", machineId: "m1" }));
        await app.waitUntil(() => isSettled(app), { timeout: 20_000 });
        await new Promise((resolve) => setTimeout(resolve, 250));
        const popWinIds = app.windowIds().filter((id) => id !== "main");
        await maybeShoot(popWinIds.length > 0 ? app.window(popWinIds[0]!) : app, shotName);
      },
    );
    const quotaAfter = app.layout("sidebar-account-quota-ag-probe");
    quotaAfterH = quotaAfter?.height ?? null;
    if (!quotaAfter) throw new Error("sidebar-account-quota-ag-probe unmounted");
    expect(Math.round(quotaAfter.height)).toBe(Math.round(refQuotaH!));
  } catch (err) {
    throw new Error(
      `SIDEBAR_SHIFT_METRICS quotaH ref=${refQuotaH} after=${quotaAfterH ?? "null"} shot=${shotName} :: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

test("Layout Sidebar 4win: background SSE push of 4 windows keeps drill-down slot stable", async () => {
  setLocale("zh-CN");
  await runSidebarStreamScenario(
    { state: "signed-in" },
    { state: "signed-in", usage: winList(FOUR_WINDOWS) },
    (app) => !app.shows("account-quota-syncing-ag-probe") && app.texts().includes("80%"),
    "7845-layout-sidebar-4win",
  );
});

test("Layout Sidebar partial: background SSE push of 5h reset keeps drill-down slot stable", async () => {
  setLocale("zh-CN");
  const initialWindows = TWO_WINDOWS.map((w, idx) => ({ ...w, usedPercent: idx === 0 ? 12 : 27 }));
  const resetWindows = TWO_WINDOWS.map((w, idx) =>
    idx === 0
      ? { ...w, usedPercent: 100, resetsAt: new Date(Date.now() - 90_000).toISOString() }
      : { ...w, usedPercent: 27 },
  );
  await runSidebarStreamScenario(
    { state: "signed-in", usage: winList(initialWindows) },
    { state: "limited", usage: winList(resetWindows) },
    (app) => !app.texts().includes("88%") && app.texts().includes("73%"),
    "7845-layout-sidebar-1win",
  );
});

test("Layout Sidebar auth: background SSE push of expired auth keeps drill-down slot stable", async () => {
  setLocale("zh-CN");
  await runSidebarStreamScenario(
    { state: "signed-in", usage: winList(EXPIRED_FULL) },
    { state: "expired", usage: winList(EXPIRED_FULL) },
    (app) => app.shows("account-status-tag-ag-probe") && !app.shows("account-quota-syncing-ag-probe"),
    "7845-layout-sidebar-auth",
  );
});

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
  //    the final landed data keeps exact 40px slot geometry.
  mode = "slow";
  const slowTargetWindows = FOUR_WINDOWS.map((w) => ({ ...w, usedPercent: Math.min(w.usedPercent, 88) }));
  nextSlowBootstrap = makeBootstrapWith(
    baseAccounts({ label: "ProbeSlowFinal", state: "signed-in", usage: winList(slowTargetWindows) }),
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
    if (!bodyMid || Math.round(bodyMid.height) !== Math.round(EXPECTED_AGY_BODY_H)) {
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
