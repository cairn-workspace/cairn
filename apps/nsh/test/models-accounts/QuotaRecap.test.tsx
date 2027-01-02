async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const RECAP = {
  windowHours: 5,
  totalTokens: 1420000,
  consumerCount: 3,
  accounts: [
    {
      accountId: "acct-work",
      label: "alice-work",
      identity: "alice-work@example.com",
      windowName: "5h",
      windowDurationMs: 18000000,
      usedPercent: 100,
      resetsAt: "2026-12-23T14:20:00.000Z",
      weeklyLeftPercent: 38,
    },
  ],
  topConsumers: [
    {
      kind: "task",
      id: "t1",
      title: "通知和授权回跳",
      seqNum: 6045,
      model: "claude-opus-4-6",
      input: 118000,
      output: 42000,
      cacheRead: 606000,
      cacheWrite: 0,
      totalTokens: 766000,
      sharePercent: 54,
    },
    {
      kind: "task",
      id: "t2",
      title: "macOS 预览包构建",
      seqNum: 6064,
      model: "claude-opus-4-6",
      input: 64000,
      output: 28000,
      cacheRead: 320000,
      cacheWrite: 0,
      totalTokens: 412000,
      sharePercent: 29,
    },
    {
      kind: "coordinator",
      id: "coord-1",
      title: "Coordinator 主对话",
      model: "claude-sonnet-4-6",
      input: 41000,
      output: 19000,
      cacheRead: 182000,
      cacheWrite: 0,
      totalTokens: 242000,
      sharePercent: 17,
    },
  ],
  nextAccountLabel: "alice-backup",
  nextAccountLeftPercent: 82,
};

const EXHAUSTED_RECAP = {
  windowHours: 5,
  totalTokens: 1904000,
  consumerCount: 3,
  accounts: [
    {
      accountId: "acct-work",
      label: "alice-work",
      identity: "alice-work@example.com",
      windowName: "5h",
      windowDurationMs: 18000000,
      usedPercent: 100,
      resetsAt: "2026-12-23T14:20:00.000Z",
      weeklyLeftPercent: 38,
    },
    {
      accountId: "acct-backup",
      label: "alice-backup",
      identity: "alice-backup@example.com",
      windowName: "5h",
      windowDurationMs: 18000000,
      usedPercent: 100,
      resetsAt: "2026-12-23T15:05:00.000Z",
      weeklyLeftPercent: 61,
    },
  ],
  topConsumers: [
    {
      kind: "task",
      id: "t1",
      title: "通知和授权回跳",
      seqNum: 6045,
      model: "claude-opus-4-6",
      input: 158000,
      output: 56000,
      cacheRead: 816000,
      cacheWrite: 0,
      totalTokens: 1030000,
      sharePercent: 54,
    },
    {
      kind: "task",
      id: "t2",
      title: "macOS 预览包构建",
      seqNum: 6064,
      model: "claude-opus-4-6",
      input: 85000,
      output: 36000,
      cacheRead: 430000,
      cacheWrite: 0,
      totalTokens: 551000,
      sharePercent: 29,
    },
    {
      kind: "coordinator",
      id: "coord-1",
      title: "Coordinator 主对话",
      model: "claude-sonnet-4-6",
      input: 52000,
      output: 24000,
      cacheRead: 247000,
      cacheWrite: 0,
      totalTokens: 323000,
      sharePercent: 17,
    },
  ],
};

const THREE_ACCOUNT_RECAP = {
  ...EXHAUSTED_RECAP,
  accounts: [
    ...EXHAUSTED_RECAP.accounts,
    {
      accountId: "acct-extra",
      label: "alice-extra",
      identity: "alice-extra@example.com",
      windowName: "5h",
      windowDurationMs: 18000000,
      usedPercent: 100,
      resetsAt: "2026-12-23T15:40:00.000Z",
      weeklyLeftPercent: 45,
    },
  ],
};

const bootstrapBody = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [{ id: "p1", name: "cairn", group: "项目" }],
  todos: [
    {
      id: "t1",
      title: "通知和授权回跳",
      projectId: "p1",
      section: "working",
      phase: "building",
      seqNum: 6045,
      spec: "把推送通知和授权回跳里剩下的旧路径全部切到原生深链。",
    },
    {
      id: "t2",
      title: "macOS 预览包构建",
      projectId: "p1",
      section: "working",
      phase: "building",
      seqNum: 6064,
      spec: "修复 macOS 预览包构建并打出一个可安装的 Cairn.app。",
    },
  ],
  machines: [
    {
      id: "m1",
      name: "Mac mini",
      online: true,
      capabilities: {
        accounts: {
          claude: {
            activeAccountId: "acct-backup",
            accounts: [
              { id: "acct-work", label: "alice-work", identity: "alice-work@example.com", state: "limited" },
              { id: "acct-backup", label: "alice-backup", identity: "alice-backup@example.com", state: "signed-in" },
            ],
          },
        },
      },
    },
  ],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
};

function startWith(
  messages: readonly Record<string, unknown>[],
  opts?: { width?: number; height?: number },
) {
  return open("../../App.tsx", {
    platform: "macos",
    width: opts?.width ?? 1280,
    height: opts?.height ?? 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrapBody },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": {
        status: 200,
        body: {
          days: [],
          totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
          models: [],
          projects: [],
          providers: [],
          machines: [],
          kinds: [],
          conversations: [],
        },
      },
    },
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("renders account_switched divider and expands top 3 usage recap with zero layout shift", async () => {
  const app = await startWith([
    {
      id: "m-1",
      role: "user",
      content: "把通知和授权回跳收尾掉，顺便盯着 macOS 预览包构建。",
      createdAt: "2026-12-23T11:42:00.000Z",
    },
    {
      id: "m-2",
      role: "assistant",
      content: "已经同时派发两个任务：通知和授权回跳在补最后几处跳转链接，macOS 预览包构建正在跑打包流程。有结果我告诉你。",
      createdAt: "2026-12-23T11:42:04.000Z",
    },
    {
      id: "sw-1",
      role: "system",
      content: JSON.stringify({
        kind: "account_switched",
        machineId: "m1",
        machineName: "Mac mini",
        vendor: "claude",
        fromLabel: "alice-work",
        toLabel: "alice-backup",
        automatic: true,
        moved: 2,
        recap: RECAP,
      }),
      createdAt: "2026-12-23T11:48:00.000Z",
    },
    {
      id: "m-3",
      role: "assistant",
      content: "已经切到备用账号，通知和授权回跳、macOS 预览包构建都在继续跑，没有中断。",
      createdAt: "2026-12-23T11:48:02.000Z",
    },
  ]);

  await app.waitFor("account-switched-sw-1");
  expect(app.texts().join(" ")).toContain("已切换账号");
  expect(app.texts().join(" ")).not.toContain("alice-work");

  const collapsedCard = app.layout("summary-card-sw-1");
  expect(collapsedCard === null || collapsedCard.height === 0).toBe(true);

  const beforeDivider = app.layout("account-switched-sw-1")!;
  const beforeToggle = app.layout("recap-toggle-sw-1")!;

  await app.press("recap-toggle-sw-1");
  await app.waitFor("summary-card-sw-1");
  await sleep(280);

  const afterDivider = app.layout("account-switched-sw-1")!;
  const afterToggle = app.layout("recap-toggle-sw-1")!;
  expect(Math.abs(afterToggle.x - beforeToggle.x)).toBeLessThan(1);
  expect(Math.abs(afterToggle.width - beforeToggle.width)).toBeLessThan(1);
  expect(Math.abs(afterDivider.y - beforeDivider.y)).toBeLessThan(1);

  const cardText = app.texts().join(" ");
  expect(cardText).toContain("1.4M");
  expect(cardText).toContain("通知和授权回跳");
  expect(cardText).toContain("54%");
  expect(cardText).toContain("macOS 预览包构建");
  expect(cardText).toContain("29%");
  expect(cardText).toContain("Coordinator 主对话");
  expect(cardText).toContain("17%");

  await app.press("recap-toggle-sw-1");
  await sleep(240);
  const closedDivider = app.layout("account-switched-sw-1")!;
  const closedToggle = app.layout("recap-toggle-sw-1")!;
  expect(Math.abs(closedToggle.x - beforeToggle.x)).toBeLessThan(1);
  expect(Math.abs(closedToggle.width - beforeToggle.width)).toBeLessThan(1);
  expect(Math.abs(closedDivider.y - beforeDivider.y)).toBeLessThan(1);

  await app.press("recap-toggle-sw-1");
  await app.waitFor("summary-card-sw-1");
  await sleep(280);
  await app.press("summary-copy-sw-1");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("通知和授权回跳"));
  expect(app.clipboard()).toContain("通知和授权回跳：766k（54%）");
  await app.press("recap-open-usage-sw-1");
  await app.waitFor("settings-nav-usage");
});

test("renders quota_exhausted divider and opens settings usage from footer", async () => {
  const app = await startWith([
    {
      id: "m-1",
      role: "user",
      content: "把通知和授权回跳收尾掉，顺便盯着 macOS 预览包构建。",
      createdAt: "2026-12-23T11:42:00.000Z",
    },
    {
      id: "m-2",
      role: "assistant",
      content: "已经同时派发两个任务：通知和授权回跳在补最后几处跳转链接，macOS 预览包构建正在跑打包流程。有结果我告诉你。",
      createdAt: "2026-12-23T11:42:04.000Z",
    },
    {
      id: "ex-1",
      role: "system",
      content: JSON.stringify({
        kind: "quota_exhausted",
        machineId: "m1",
        machineName: "Mac mini",
        vendor: "claude",
        pausedTasks: 2,
        earliestResetAt: "2026-12-23T14:20:00.000Z",
        recap: EXHAUSTED_RECAP,
      }),
      createdAt: "2026-12-23T12:18:00.000Z",
    },
  ]);

  await app.waitFor("quota-exhausted-ex-1");
  expect(app.texts().join(" ")).toContain("额度用完了");
  expect(app.texts().join(" ")).not.toContain("Claude 全部账号已用完");

  await app.press("recap-toggle-ex-1");
  await app.waitFor("recap-card-ex-1");
  await sleep(280);
  const text = app.texts().join(" ");
  expect(text).toContain("alice-work");
  expect(text).toContain("alice-backup");
  expect(text).toContain("1.9M");
  expect(text).toContain("通知和授权回跳");

  await app.press("recap-open-usage-ex-1");
  await app.waitFor("settings-nav-usage");
});

test("minimum 920x680 window with right panel open and 3 exhausted accounts wraps without clipping", async () => {
  const app = await startWith(
    [
      {
        id: "m-1",
        role: "user",
        content: "检查一下目前三个账号的额度使用情况。",
        createdAt: "2026-12-23T11:42:00.000Z",
      },
      {
        id: "ex-narrow",
        role: "system",
        content: JSON.stringify({
          kind: "quota_exhausted",
          machineId: "m1",
          machineName: "Mac mini",
          vendor: "claude",
          pausedTasks: 2,
          earliestResetAt: "2026-12-23T14:20:00.000Z",
          recap: THREE_ACCOUNT_RECAP,
        }),
        createdAt: "2026-12-23T12:18:00.000Z",
      },
    ],
    { width: 920, height: 680 },
  );

  await app.waitFor("quota-exhausted-ex-narrow");
  await app.press("right-toggle-btn");
  await sleep(220);
  await app.press("recap-toggle-ex-narrow");
  await app.waitFor("recap-card-ex-narrow");
  await sleep(280);

  const card = app.layout("recap-card-ex-narrow")!;
  const copy = app.layout("recap-copy-ex-narrow")!;
  const rightPanel = app.layout("right-panel")!;
  expect(card.x).toBeGreaterThanOrEqual(0);
  expect(card.x + card.width).toBeLessThanOrEqual(rightPanel.x + 1);
  expect(copy.x + copy.width).toBeLessThanOrEqual(card.x + card.width + 1);
  expect(app.texts().join(" ")).toContain("alice-extra");
});

const LONG_LABEL = "a-very-long-mailbox-name-for-the-platform-team@subsidiary.example-corporation.com";

test("one account out: names it, shows the real remainder and keeps rows without a task unclickable", async () => {
  const app = await startWith([
    {
      id: "one",
      role: "system",
      content: JSON.stringify({
        kind: "quota_exhausted",
        machineId: "m1",
        machineName: "Mac mini",
        vendor: "claude",
        exhaustedAccountLabel: "alice-work",
        pausedTasks: 1,
        earliestResetAt: "2026-12-23T14:20:00.000Z",
        recap: {
          ...EXHAUSTED_RECAP,
          accounts: [{ ...EXHAUSTED_RECAP.accounts[0], usedPercent: 97 }],
          topConsumers: [{ ...EXHAUSTED_RECAP.topConsumers[0], id: "gone" }],
        },
      }),
      createdAt: "2026-12-23T12:18:00.000Z",
    },
  ]);
  await app.waitFor("recap-toggle-one");
  await app.press("recap-toggle-one");
  await app.waitFor("recap-card-one");
  await sleep(280);
  const text = app.texts().join(" ");
  expect(text).toContain("alice-work 额度用完");
  expect(text.includes("全部账号已用完")).toBe(false);
  expect(text).toContain("剩 3%");
  expect(text.includes("剩 0%")).toBe(false);
  let pressed = true;
  try {
    await app.press("recap-consumer-gone");
  } catch {
    pressed = false;
  }
  expect(pressed).toBe(false);
});

test("long account names stay inside the conversation column", async () => {
  const app = await startWith(
    [
      {
        id: "long",
        role: "system",
        content: JSON.stringify({
          kind: "account_switched",
          machineId: "m1",
          machineName: "Mac mini",
          vendor: "claude",
          fromLabel: LONG_LABEL,
          toLabel: LONG_LABEL,
          automatic: true,
          moved: 2,
          recap: RECAP,
        }),
        createdAt: "2026-12-23T11:48:00.000Z",
      },
    ],
    { width: 920, height: 680 },
  );
  await app.waitFor("recap-toggle-long");
  await app.press("right-toggle-btn");
  await sleep(220);
  const row = app.layout("account-switched-long")!;
  const headline = app.layout("recap-headline-long")!;
  expect(headline.x).toBeGreaterThanOrEqual(row.x);
  expect(headline.x + headline.width).toBeLessThanOrEqual(row.x + row.width + 1);
});
