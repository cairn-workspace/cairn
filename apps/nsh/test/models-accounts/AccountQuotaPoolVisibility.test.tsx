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
    () => app.shows("account-quota-body-ag-probe"),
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

function expectRows(app: AppHandle, rows: readonly (readonly [label: string, value: string])[]) {
  rows.forEach(([label, value], i) => {
    expect(slotHasText(app, i, label)).toBe(true);
    expect(slotHasText(app, i, value)).toBe(true);
  });
  expect(app.shows(`account-quota-slot-${rows.length}-ag-probe`)).toBe(false);
  expect(app.texts()).not.toContain("—");
}

function expectRowsInside(app: AppHandle, count: number, rightInsetPx: number) {
  const body = needRect(app, "account-quota-body-ag-probe");
  let bottom = -Infinity;
  for (let i = 0; i < count; i++) {
    const r = needRect(app, `account-quota-slot-${i}-ag-probe`);
    expect(Math.round(r.height)).toBe(18);
    expect(r.y).toBeGreaterThan(bottom - 0.5);
    bottom = r.y + r.height;
    expect(r.x + r.width).toBeLessThanOrEqual(body.x + body.width - rightInsetPx + 1);
  }
  expect(Math.abs(body.y + body.height - bottom)).toBeLessThanOrEqual(1);
}

const ALL_ROWS = [
  ["Gemini · 5 小时", "81%"],
  ["Gemini · 每周", "62%"],
  ["Claude/GPT · 5 小时", "93%"],
  ["Claude/GPT · 每周", "47%"],
] as const;
const WEEKLY_ROWS = [ALL_ROWS[1], ALL_ROWS[3]] as const;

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

  expectRows(app, ALL_ROWS);
  expectRowsInside(app, 4, 0);
});

test("Pool Models: a row goes when its window has passed, and an account without numbers shows none", async () => {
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
  await app.waitUntil(() => slotHasText(app, 3, "47%"), { timeout: 15_000 });

  ctx.setProbe({ label: "PoolVis-after-exp", usage: winList(expiredFiveHours()) });
  await app.press("models-refresh");
  await app.waitUntil(() => app.texts().includes("PoolVis-after-exp") && slotHasText(app, 1, "47%"), {
    timeout: 15_000,
  });
  await shoot(app, "9286-models-5h-passed", true);
  expectRows(app, WEEKLY_ROWS);
  expectRowsInside(app, 2, 0);

  ctx.setProbe({ label: "PoolVis-no-numbers", usage: winList([]) });
  await app.press("models-refresh");
  await app.waitUntil(() => app.texts().includes("PoolVis-no-numbers"), { timeout: 15_000 });
  await app.waitUntil(() => !app.shows("account-quota-body-ag-probe"), { timeout: 15_000 });
  await shoot(app, "9286-models-no-numbers", true);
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
  expectRows(app, [
    ["Gemini · 每周", "88%"],
    ["Claude/GPT · 5 小时", "75%"],
  ]);
});

test("Pool Sidebar: every reported window has a row inside the popover", async () => {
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
  expectRows(app, ALL_ROWS);
  expectRowsInside(app, 4, 8);

  ctx.setProbe({ state: "signed-in", usage: winList(expiredFiveHours()) });
  ctx.pushQuotaSse();
  await app.waitUntil(() => slotHasText(app, 1, "47%"), { timeout: 15_000 });
  await shoot(app, "9286-sidebar-5h-passed", false);
  expectRows(app, WEEKLY_ROWS);
  expectRowsInside(app, 2, 8);
});
