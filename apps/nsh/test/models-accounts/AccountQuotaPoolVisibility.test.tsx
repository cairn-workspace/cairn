import { expect, test, type OpenOptions, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition, type LayoutRect } from "../assert-layout-stability";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;
type AppHandle = Awaited<ReturnType<typeof open>>;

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

const HOUR = 3_600_000;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

function poolWin(
  id: string,
  group: "Gemini Models" | "Claude and GPT models",
  weekly: boolean,
  usedPercent: number,
  resetMs: number,
): TestWindow {
  return {
    id,
    name: `${group} ${weekly ? "weekly" : "5h"}`,
    scope: { kind: "models", name: group },
    durationMs: weekly ? WEEK : 5 * HOUR,
    usedPercent,
    resetsAt: new Date(Date.now() + resetMs).toISOString(),
  };
}

// Deliberately scrambled order (3p first, 5h/weekly interleaved): UI must group by pool, not array order.
function fourPoolWindows(): TestWindow[] {
  return [
    poolWin("3p-weekly", "Claude and GPT models", true, 53, 3 * DAY + 2 * HOUR), // left 47
    poolWin("gemini-5h", "Gemini Models", false, 19, 2 * HOUR + 15 * 60_000), // left 81
    poolWin("3p-5h", "Claude and GPT models", false, 7, 3 * HOUR + 5 * 60_000), // left 93
    poolWin("gemini-weekly", "Gemini Models", true, 38, 4 * DAY + HOUR), // left 62
  ];
}

function expiredFiveHours(): TestWindow[] {
  return fourPoolWindows().map((w) =>
    w.durationMs === 5 * HOUR
      ? { ...w, usedPercent: 100, resetsAt: new Date(Date.now() - 60_000).toISOString() }
      : w,
  );
}

function winList(windows: TestWindow[]) {
  return { updatedAt: Date.now(), windows };
}

function otherAccounts(): TestAccount[] {
  return [
    {
      id: "ag-healthy",
      label: "Other AGY",
      identity: "other@example.com",
      state: "signed-in",
      usage: winList([
        poolWin("gemini-5h", "Gemini Models", false, 5, HOUR), // 95
        poolWin("gemini-weekly", "Gemini Models", true, 6, DAY), // 94
        poolWin("3p-5h", "Claude and GPT models", false, 15, HOUR), // 85
        poolWin("3p-weekly", "Claude and GPT models", true, 20, DAY), // 80
      ]),
    },
    {
      id: "ag-next",
      label: "Third AGY",
      identity: "third@example.com",
      state: "signed-in",
      usage: winList([
        poolWin("gemini-5h", "Gemini Models", false, 10, HOUR), // 90
        poolWin("gemini-weekly", "Gemini Models", true, 11, DAY), // 89
      ]),
    },
  ];
}

function makeBootstrap(probe: TestAccount) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "zh-CN" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    todos: [],
    machines: [
      {
        id: "m1",
        name: "Office Mac mini",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          accounts: {
            antigravity: {
              activeAccountId: "ag-probe",
              accounts: [probe, ...otherAccounts()],
            },
          },
        },
      },
    ],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  };
}

async function openPoolApp(probe: TestAccount, extraNetwork: Network = {}) {
  let current = makeBootstrap(probe);
  const pendingFrames: string[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 900,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.SETTINGS_SECTION]: "models",
    },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: current }),
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/projects*": { status: 200, body: [{ id: "p1", name: "cairn" }] },
      "POST *accounts/quota/ensure-fresh": { status: 202, body: { ok: true, dispatched: 1, machineIds: ["m1"] } },
      "POST *account-logins/refresh*": { status: 200, body: { asked: 1 } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
      "GET *mcp-connectors*": { status: 200, body: { connectors: [] } },
      "POST *api/auth/stream-ticket*": {
        status: 200,
        body: { ticket: "ticket-pool", testStreamPath: "/api/test-team-stream" },
      },
      "GET *api/test-team-stream*": (): StubResponse => {
        const next = pendingFrames.shift();
        return next !== undefined
          ? { status: 200, body: { frame: next, nextDelayMs: 40 } }
          : { status: 200, body: { empty: true, nextDelayMs: 60 } };
      },
      ...extraNetwork,
    },
  });
  await app.waitFor("cairn");
  return {
    app,
    setProbe(patch: Partial<TestAccount>) {
      current = { ...current, machines: current.machines.map((m) => ({
        ...m,
        capabilities: {
          ...m.capabilities,
          accounts: {
            antigravity: {
              ...m.capabilities.accounts.antigravity,
              accounts: m.capabilities.accounts.antigravity.accounts.map((a) =>
                a.id === "ag-probe" ? { ...a, ...patch } : a,
              ),
            },
          },
        },
      })) };
    },
    pushQuotaSse() {
      pendingFrames.push(JSON.stringify({ type: "machine_quota", machineId: "m1" }));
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
  await app.waitUntil(
    () => app.shows("account-quota-body-ag-probe") && !app.shows("account-quota-syncing-ag-probe"),
    { timeout: 15_000 },
  );
}

async function shoot(app: AppHandle, name: string, settingsWindow: boolean) {
  try {
    const target = settingsWindow ? app.window("settings") : app;
    const bytes = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(bytes.byteLength).toBeGreaterThan(1024);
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

function needRect(app: AppHandle, id: string): LayoutRect {
  const r = app.layout(id);
  if (!r) throw new Error(`expected layout rect for ${id}`);
  return r;
}

function expectSameRect(prev: LayoutRect, next: LayoutRect, label: string) {
  for (const dim of ["x", "y", "width", "height"] as const) {
    if (Math.abs(next[dim] - prev[dim]) > 1) {
      throw new Error(`${label} changed ${dim}: ${prev[dim]} -> ${next[dim]}`);
    }
  }
}

const SLOT_IDS = [0, 1, 2, 3].map((i) => `account-quota-slot-${i}-ag-probe`);

function slotHasText(app: AppHandle, i: number, text: string): boolean {
  return app.shows(`id:account-quota-slot-${i}-ag-probe >> text:${text}`);
}

function expectSlotLabels(app: AppHandle, labels: [string, string, string, string]) {
  for (let i = 0; i < 4; i++) {
    expect(slotHasText(app, i, labels[i] ?? "")).toBe(true);
  }
}

function expectSlotValues(app: AppHandle, values: [string, string, string, string], maxRightX?: number) {
  for (let i = 0; i < 4; i++) {
    const sel = `id:account-quota-slot-${i}-ag-probe >> text:${values[i] ?? ""}`;
    expect(app.shows(sel)).toBe(true);
    if (maxRightX !== undefined) {
      const r = app.layout(sel);
      if (!r) throw new Error(`missing text rect ${sel}`);
      expect(r.x + r.width).toBeLessThanOrEqual(maxRightX + 1);
    }
  }
}

function belowSiblingIds(app: AppHandle): string[] {
  const y = needRect(app, "account-m1-ag-probe").y;
  return ["account-m1-ag-healthy", "account-m1-ag-next"].filter(
    (id) => app.layout(id) !== null && needRect(app, id).y > y + 5,
  );
}

function assertFourSlotsCleanGeometry(app: AppHandle, body: LayoutRect, expectedHeight: number, rightInsetPx: number) {
  expect(Math.abs(body.height - expectedHeight)).toBeLessThanOrEqual(1);
  let prevBottom = -Infinity;
  for (const id of SLOT_IDS) {
    const r = needRect(app, id);
    expect(Math.round(r.height)).toBe(18);
    expect(r.y).toBeGreaterThan(prevBottom - 0.5);
    prevBottom = r.y + r.height;
    expect(r.x).toBeGreaterThanOrEqual(body.x - 1);
    expect(r.x + r.width).toBeLessThanOrEqual(body.x + body.width - rightInsetPx + 1);
  }
}

test("Pool Models: all 4 Antigravity windows stay directly visible in 4 semantic rows despite scrambled order", async () => {
  setLocale("zh-CN");
  const { app } = await openPoolApp({
    id: "ag-probe",
    label: "PoolVis-scrambled",
    identity: "probe@example.com",
    state: "signed-in",
    usage: winList(fourPoolWindows()),
  });
  await openSettingsModels(app);
  await app.waitUntil(() => app.texts().includes("47%") && app.texts().includes("93%"), { timeout: 15_000 });
  await new Promise((r) => setTimeout(r, 350));

  await shoot(app, "7845-pool-models-4win", true);

  expectSlotValues(app, ["81%", "62%", "93%", "47%"]);
  expectSlotLabels(app, ["Gemini · 5 小时", "Gemini · 每周", "Claude/GPT · 5 小时", "Claude/GPT · 每周"]);

  assertFourSlotsCleanGeometry(app, needRect(app, "account-quota-body-ag-probe"), 84, 0);
});

test("Pool Models: both 5h windows expiring only empties 5h slots and keeps every slot rect fixed", async () => {
  setLocale("zh-CN");
  const ctx = await openPoolApp({
    id: "ag-probe",
    label: "PoolVis-before-exp",
    identity: "probe@example.com",
    state: "signed-in",
    usage: winList(fourPoolWindows()),
  });
  const app = ctx.app;
  await openSettingsModels(app);
  await app.waitUntil(() => app.texts().includes("47%") && app.texts().includes("81%"), {
    timeout: 15_000,
  });
  await new Promise((r) => setTimeout(r, 300));

  const beforeSlots = Object.fromEntries(SLOT_IDS.map((id) => [id, needRect(app, id)]));
  const beforeBody = needRect(app, "account-quota-body-ag-probe");

  await assertStableAcrossTransition(
    app,
    { siblingTestIds: belowSiblingIds(app), actionButtonTestIds: ["account-menu-ag-probe"] },
    async () => {
      ctx.setProbe({
        label: "PoolVis-after-exp",
        state: "signed-in",
        usage: winList(expiredFiveHours()),
      });
      await app.press("models-refresh");
      await app.waitUntil(
        () =>
          app.texts().includes("PoolVis-after-exp") &&
          slotHasText(app, 0, "—") &&
          slotHasText(app, 2, "—") &&
          !app.texts().includes("81%") &&
          !app.texts().includes("93%"),
        { timeout: 15_000 },
      );
      await new Promise((r) => setTimeout(r, 350));
      await shoot(app, "7845-pool-models-5h-expired", true);
    },
  );

  expectSlotValues(app, ["—", "62%", "—", "47%"]);
  expectSlotLabels(app, ["Gemini · 5 小时", "Gemini · 每周", "Claude/GPT · 5 小时", "Claude/GPT · 每周"]);
  expectSameRect(beforeBody, needRect(app, "account-quota-body-ag-probe"), "body");
  for (const id of SLOT_IDS) {
    const prev = beforeSlots[id];
    if (!prev) throw new Error(`missing before rect ${id}`);
    expectSameRect(prev, needRect(app, id), id);
  }
});

test("Pool Models: asymmetric pool data (only 3p 5h and Gemini weekly) never cross-assigns slots", async () => {
  setLocale("zh-CN");
  const { app } = await openPoolApp({
    id: "ag-probe",
    label: "PoolVis-asym",
    identity: "probe@example.com",
    state: "signed-in",
    usage: winList([
      poolWin("3p-5h", "Claude and GPT models", false, 25, 37 * 60_000), // left 75
      poolWin("gemini-weekly", "Gemini Models", true, 12, 5 * DAY), // left 88
    ]),
  });
  await openSettingsModels(app);
  await app.waitUntil(() => app.texts().includes("75%") && app.texts().includes("88%"), {
    timeout: 15_000,
  });
  await new Promise((r) => setTimeout(r, 300));

  await shoot(app, "7845-pool-models-asymmetric", true);
  expectSlotValues(app, ["—", "88%", "75%", "—"]);
  expectSlotLabels(app, ["Gemini · 5 小时", "Gemini · 每周", "Claude/GPT · 5 小时", "Claude/GPT · 每周"]);
  assertFourSlotsCleanGeometry(app, needRect(app, "account-quota-body-ag-probe"), 84, 0);
});

test("Pool Sidebar: 4 semantic rows show all 4 quotas with zero overflow and fixed geometry", async () => {
  setLocale("zh-CN");
  const ctx = await openPoolApp({
    id: "ag-probe",
    label: "PoolVis-sidebar",
    identity: "probe@example.com",
    state: "signed-in",
    usage: winList(fourPoolWindows()),
  });
  const app = ctx.app;
  await app.waitFor("place-menu-trigger", { timeout: 15_000 });
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list", { timeout: 15_000 });
  await app.press("place-option-m1");
  await app.waitFor("place-popover-accounts", { timeout: 15_000 });
  await app.waitUntil(() => app.texts().includes("81%") && app.texts().includes("93%"), {
    timeout: 15_000,
  });
  await new Promise((r) => setTimeout(r, 350));

  await shoot(app, "7845-pool-sidebar-4win", false);
  expectSlotValues(app, ["81%", "62%", "93%", "47%"]);

  const outer = needRect(app, "sidebar-account-quota-ag-probe");
  assertFourSlotsCleanGeometry(app, outer, 72, 8);
  const innerRight = outer.x + outer.width - 8;
  expectSlotValues(app, ["81%", "62%", "93%", "47%"], innerRight);

  const beforeSlots = Object.fromEntries(SLOT_IDS.map((id) => [id, needRect(app, id)]));
  const btnIds = ["sidebar-account-btn-ag-healthy", "sidebar-account-btn-ag-next"];
  const beforeBtns = Object.fromEntries(btnIds.map((id) => [id, needRect(app, id)]));

  ctx.setProbe({ state: "signed-in", usage: winList(expiredFiveHours()) });
  ctx.pushQuotaSse();
  await app.waitUntil(() => slotHasText(app, 0, "—") && slotHasText(app, 2, "—"), {
    timeout: 15_000,
  });
  await new Promise((r) => setTimeout(r, 350));

  expectSlotValues(app, ["—", "62%", "—", "47%"]);
  expectSameRect(outer, needRect(app, "sidebar-account-quota-ag-probe"), "sidebar-outer");
  for (const id of SLOT_IDS) {
    const prev = beforeSlots[id];
    if (!prev) throw new Error(`missing before rect ${id}`);
    expectSameRect(prev, needRect(app, id), id);
  }
  for (const id of btnIds) {
    const prev = beforeBtns[id];
    if (!prev) throw new Error(`missing before btn rect ${id}`);
    expectSameRect(prev, needRect(app, id), id);
  }
  await shoot(app, "7845-pool-sidebar-after-5h", false);
});
