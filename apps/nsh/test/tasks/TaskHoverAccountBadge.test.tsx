import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const NOW = Date.now();
const STEP_HOLD = Number(process.env.CAIRN_RECORD_STEP_HOLD_MS || process.env.CAIRN_STEP_HOLD_MS || 0);

function bootstrapBody() {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "zh" },
    machines: [
      {
        id: "m1",
        name: "Mac",
        online: true,
        capabilities: { osPlatform: "darwin", arch: "arm64", computerName: "MacBook Pro" },
      },
      {
        id: "m2",
        name: "studio-mac-mini-arm64",
        online: true,
        capabilities: { osPlatform: "darwin", arch: "arm64", computerName: "Mac mini" },
      },
    ],
    projects: [
      { id: "p1", name: "cairn", icon: "cloud", color: "rose", baseBranch: "main" },
    ],
    modelSources: {
      sources: [
        {
          provider: "antigravity",
          runtime: "antigravity",
          label: "Antigravity",
          models: [{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
        },
      ],
    },
    providers: {
      providers: [
        {
          id: "antigravity",
          providerId: "antigravity",
          label: "Antigravity",
          models: [{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
        },
      ],
    },
    todos: [
      {
        id: "todo-pro",
        projectId: "p1",
        title: "页面排版重排与空内容清理",
        spec: "复跑 red-on-parent 负对照验证",
        phase: "building",
        section: "working",
        seqNum: 1,
        lastRunAt: NOW - 44 * 60_000,
        phaseAt: NOW - 44 * 60_000,
        execution: {
          runtime: "antigravity",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          machineId: "m1",
          accountId: "acct-pro",
          accountIdentity: "alice@example.com",
          accountPlan: "Google AI Pro",
        },
      },
      {
        id: "todo-long",
        projectId: "p1",
        title: "修复 Antigravity 账号池切换后配额缓存延迟刷新的竞态问题",
        spec: "排查多账号并发刷新",
        phase: "building",
        section: "working",
        seqNum: 2,
        lastRunAt: NOW - 2 * 3_600_000,
        phaseAt: NOW - 2 * 3_600_000,
        execution: {
          runtime: "antigravity",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          machineId: "m2",
          accountId: "acct-ultra",
          accountIdentity: "alex.workspace.ultra@example.com",
          accountPlan: "Google AI Ultra",
        },
      },
      {
        id: "todo-none",
        projectId: "p1",
        title: "清理遗留工作树与构建缓存",
        phase: "building",
        section: "working",
        seqNum: 3,
        lastRunAt: NOW - 3 * 86_400_000,
        phaseAt: NOW - 3 * 86_400_000,
        execution: {
          runtime: "antigravity",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          machineId: "m1",
        },
      },
    ],
  };
}

async function openFixture(colorScheme: "light" | "dark") {
  return open("../../App.tsx", {
    platform: "macos",
    colorScheme,
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: colorScheme,
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "tok", source: "remote" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrapBody() },
      "GET *api/todos/*": { status: 200, body: {} },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
}

test("task hover card uses compact two-zone layout and unified model/plan tags (light)", async () => {
  const app = await openFixture("light");

  await app.waitFor("worker-row-todo-pro");
  await app.waitFor("worker-row-todo-long");
  await app.waitFor("worker-row-todo-none");

  await app.hover("worker-row-todo-pro");
  await app.waitUntil(
    () =>
      app.shows("hover-todo") &&
      app.shows("hover-todo-status") &&
      app.shows("hover-todo-model-tag") &&
      app.shows("hover-todo-context-row") &&
      app.shows("hover-todo-account-row") &&
      app.shows("hover-todo-plan-tag") &&
      app.layout("hover-todo-project") !== null &&
      app.layout("hover-todo-machine") !== null &&
      app.layout("hover-todo-age") !== null &&
      app.layout("hover-todo-context-row") !== null &&
      app.layout("hover-todo-account-row") !== null &&
      app.layout("hover-todo-account") !== null &&
      app.layout("hover-todo-plan-tag") !== null,
  );

  const proTexts = app.texts();
  expect(proTexts.some((line) => line.includes("复跑 red-on-parent 负对照验证"))).toBe(false);
  expect(proTexts.some((line) => line.includes("Orchestrator (Neon)"))).toBe(true);
  expect(proTexts.some((line) => line.includes("alice@example.com"))).toBe(true);
  expect(proTexts.some((line) => line === "AI Pro")).toBe(true);
  expect(proTexts.some((line) => line.includes("alice@example.com · Google AI Pro"))).toBe(false);

  const statusLayout = app.layout("hover-todo-status")!;
  const modelTagLayout = app.layout("hover-todo-model-tag")!;
  expect(statusLayout.width).toBeGreaterThanOrEqual(48);
  expect(statusLayout.x + statusLayout.width).toBeLessThanOrEqual(modelTagLayout.x + 1);
  expect(proTexts.some((line) => line === "运行中")).toBe(true);

  const proj = app.layout("hover-todo-project")!;
  const mach = app.layout("hover-todo-machine")!;
  const age = app.layout("hover-todo-age")!;
  const ctxRow = app.layout("hover-todo-context-row")!;
  const accRow = app.layout("hover-todo-account-row")!;
  const acc = app.layout("hover-todo-account")!;
  const plan = app.layout("hover-todo-plan-tag")!;

  expect(Math.abs(proj.y - mach.y)).toBeLessThanOrEqual(2);
  expect(Math.abs(proj.y - age.y)).toBeLessThanOrEqual(2);
  expect(accRow.y).toBeGreaterThan(ctxRow.y);
  expect(Math.abs(acc.y - plan.y)).toBeLessThanOrEqual(2);

  if (STEP_HOLD > 0) await app.wait(STEP_HOLD);
  await app.screenshot("dist/nsh-screenshots/01-task-hover-redesigned.png").catch(() => undefined);

  await app.hover("worker-row-todo-long");
  await app.waitUntil(
    () =>
      app.texts().some((line) => line === "AI Ultra") &&
      app.layout("hover-todo-project") !== null &&
      app.layout("hover-todo-machine") !== null &&
      app.layout("hover-todo-age") !== null,
  );

  const longProj = app.layout("hover-todo-project")!;
  const longMach = app.layout("hover-todo-machine")!;
  const longAge = app.layout("hover-todo-age")!;
  expect(Math.abs(longProj.y - longMach.y)).toBeLessThanOrEqual(2);
  expect(Math.abs(longProj.y - longAge.y)).toBeLessThanOrEqual(2);

  if (STEP_HOLD > 0) await app.wait(STEP_HOLD);
  await app.screenshot("dist/nsh-screenshots/02-task-hover-long-overflow.png").catch(() => undefined);

  await app.hover("worker-row-todo-none");
  await app.waitUntil(
    () =>
      !app.texts().some((line) => line === "AI Ultra") &&
      app.shows("hover-todo-context-row") &&
      app.texts().some((line) => line === "3 天前"),
  );
  expect(app.shows("hover-todo-account-row")).toBe(false);
  expect(app.shows("hover-todo-plan-tag")).toBe(false);
  expect(app.shows("hover-todo-context-row")).toBe(true);

  if (STEP_HOLD > 0) await app.wait(STEP_HOLD);
  await app.screenshot("dist/nsh-screenshots/03-task-hover-no-account.png").catch(() => undefined);
});

test("task hover card renders cleanly in dark mode", async () => {
  const app = await openFixture("dark");

  await app.waitFor("worker-row-todo-pro");
  await app.hover("worker-row-todo-pro");
  await app.waitFor("hover-todo");
  await app.waitFor("hover-todo-plan-tag");
  await app.waitUntil(() => app.texts().some((line) => line === "AI Pro"));

  if (STEP_HOLD > 0) await app.wait(STEP_HOLD);
  await app.screenshot("dist/nsh-screenshots/04-task-hover-dark.png").catch(() => undefined);
});
