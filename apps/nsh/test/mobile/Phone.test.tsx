import { type App, expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { NETWORK, SIGNED_IN, SITUATIONS } from "../../feature-map/world";

async function phone(extra: { signedOut?: boolean; dark?: boolean } = {}): Promise<App> {
  const app = await open("../../App.tsx", {
    platform: "ios",
    storage: extra.signedOut ? {} : extra.dark ? { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" } : SIGNED_IN,
    network: extra.signedOut ? { ...NETWORK, "GET *api/bootstrap": { status: 401, body: { error: "Unauthorized" } } } : NETWORK,
    modules: extra.signedOut ? { os: { homedir: () => "/nobody" } } : undefined,
  });
  await app.waitFor(extra.signedOut ? "pairing-view" : "assistant-bubble");
  return app;
}

test("a phone starts on L1 Coordinator Chat, not the desktop's columns", async () => {
  const app = await phone();
  expect(app.count("phone-home")).toBe(1);
  expect(app.count("sidebar")).toBe(0);
  expect(app.count("conversation-pane")).toBe(1);
  expect(app.count("phone-tab-dock")).toBe(1);
});

test("left workspace drawer slides over in dark mode with Sidebar parity, canonical icons, and HIG touch targets", async () => {
  const app = await phone({ dark: true });
  const triggerLayout = app.layout("phone-drawer-btn")!;
  expect(triggerLayout.width).toBeGreaterThanOrEqual(44);
  expect(triggerLayout.height).toBeGreaterThanOrEqual(44);
  expect(app.count("phone-drawer")).toBe(0);

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer");
  expect(app.count("phone-drawer-brand")).toBe(0);
  expect(app.count("phone-drawer-active-card")).toBe(0);
  await app.waitFor("phone-drawer-coordinator");
  await app.waitFor("phone-drawer-all-threads");
  await app.waitFor("phone-drawer-new-folder");
  await app.waitFor("phone-drawer-backdrop");
  await app.waitFor("open-settings-btn");

  const drawerLayout = app.layout("phone-drawer")!;
  const backdropLayout = app.layout("phone-drawer-backdrop")!;
  expect(drawerLayout.x).toBe(0);
  expect(drawerLayout.width).toBeLessThanOrEqual(340);
  expect(drawerLayout.width).toBeGreaterThan(200);
  expect(backdropLayout.x).toBeGreaterThanOrEqual(drawerLayout.width - 1);
  expect(backdropLayout.width).toBeGreaterThan(40);

  for (const id of [
    "phone-drawer-coordinator",
    "phone-drawer-all-threads",
    "phone-drawer-new-folder",
    "open-settings-btn",
  ]) {
    const box = app.layout(id)!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  await app.wait(150);
  await app.screenshot("dist/nsh-screenshots/01-phone-drawer-dark.png").catch(() => undefined);

  await app.press("phone-drawer-backdrop");
  await app.waitUntil(() => app.count("phone-drawer") === 0);
  await app.wait(150);
  await app.screenshot("dist/nsh-screenshots/02-phone-home-dark.png").catch(() => undefined);

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer-project-p3");
  await app.press("phone-drawer-project-p3");
  await app.waitFor("conversation-pane");
  await app.waitUntil(() => app.count("phone-drawer") === 0);
});

test("a project opens its conversation as a page and back returns to root", async () => {
  const app = await phone();
  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer-project-p3");
  await app.press("phone-drawer-project-p3");
  await app.waitFor("phone-back");
  await app.press("phone-back");
  await app.waitUntil(() => app.count("phone-back") === 0);
  expect(app.count("phone-home")).toBe(1);
  expect(app.count("phone-tab-dock")).toBe(1);
});

test("a task opens as a page, and leaving it closes its tab", async () => {
  const app = await phone();
  await app.press("phone-tab-tasks");
  await app.waitFor("worker-row-t-merge");
  await app.press("worker-row-t-merge");
  await app.waitFor("task-thread-tab-t-merge");
  await app.press("phone-back");
  await app.waitUntil(() => app.count("task-thread-tab-t-merge") === 0);
  expect(app.count("phone-home")).toBe(1);
  await app.press("worker-row-t-merge");
  await app.waitFor("task-thread-tab-t-merge");
});

test("a menu opens as a sheet and its choice runs", async () => {
  const app = await phone();
  await app.waitFor("conversation-pane");
  await app.press("phone-panels");
  await app.waitFor("phone-menu");
  await app.press("text:成果");
  await app.waitFor("right-panel");
  await app.waitUntil(() => app.count("phone-menu") === 0);
  await app.press("phone-back");
  await app.waitUntil(() => app.count("right-panel") === 0);
  expect(app.count("conversation-pane")).toBe(1);
});

test("the model picker opens as a sheet", async () => {
  const app = await phone();
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
});

async function openPhoneSettings(app: App) {
  await app.press("phone-drawer-btn");
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("phone-settings");
}

async function verifyPrimarySettings(ids: readonly string[]) {
  const app = await phone();
  await openPhoneSettings(app);
  for (const id of ids) {
    await app.waitFor("phone-settings");
    await app.press(`settings-nav-${id}`);
    await app.waitFor(`phone-settings-${id}`);
    await app.waitUntil(() => app.count("phone-settings") === 0);
    await app.press("phone-back");
    await app.waitUntil(() => app.count(`phone-settings-${id}`) === 0);
  }
  await app.waitFor("phone-settings");
  await app.press("phone-settings-done");
  await app.waitUntil(() => app.count("phone-settings") === 0);
}

async function verifyAdvancedSettings(ids: readonly string[]) {
  const app = await phone();
  await openPhoneSettings(app);
  await app.press("settings-nav-advanced");
  await app.waitFor("phone-settings-advanced");
  await app.waitUntil(() => app.count("phone-settings") === 0);
  for (const id of ids) {
    await app.press(`settings-nav-${id}`);
    await app.waitFor(`phone-settings-${id}`);
    await app.press("phone-back");
    await app.waitUntil(() => app.count(`phone-settings-${id}`) === 0);
  }
  await app.press("phone-back");
  await app.waitUntil(() => app.count("phone-settings-advanced") === 0);
  await app.waitFor("phone-settings");
  await app.press("phone-settings-done");
  await app.waitUntil(() => app.count("phone-settings") === 0);
}

test("settings open as a sheet and general/projects sections open as pages", async () => {
  await verifyPrimarySettings(["general", "projects"]);
});

test("settings usage/models sections open as pages", async () => {
  await verifyPrimarySettings(["usage", "models"]);
});

test("settings machines/skills/apps/automations sections open as pages", async () => {
  await verifyPrimarySettings(["machines", "apps"]);
  await verifyAdvancedSettings(["skills", "automations"]);
});

test("settings advanced voice section opens as page", async () => {
  await verifyAdvancedSettings(["voice"]);
});

test("settings advanced git/web-search sections open as pages", async () => {
  await verifyAdvancedSettings(["git", "web-search"]);
});

test("settings advanced im/secrets sections open as pages", async () => {
  await verifyAdvancedSettings(["im", "secrets"]);
});

test("a phone without a server asks for one", async () => {
  const app = await phone({ signedOut: true });
  await app.waitFor("pairing-url-input");
  expect(app.count("phone-home")).toBe(0);
});

test("search on a phone leaves out what only a desktop has", async () => {
  const app = await phone();
  await app.press("phone-quick-search");
  await app.waitFor("text:新建项目…");
  for (const [typed, kept, absent] of [["打开", "打开成果", "打开终端"], ["快捷键", "没有", "查看快捷键"], ["侧边栏", "没有", "显示或隐藏侧边栏"]] as const) {
    await app.clear("label:搜索内容");
    await app.type("label:搜索内容", typed);
    await app.wait(200);
    if (kept !== "没有") await app.waitFor(`text:${kept}`);
    expect(app.count(`text:${absent}`)).toBe(0);
  }
});

test("a file goes to the share sheet, never to a Mac program", async () => {
  const app = await phone();
  await app.waitFor("message-image-shot-1");
  await app.scroll("conversation-scroll", -2000);
  await app.press("message-image-shot-1");
  await app.waitFor("text:分享");
  expect(app.count("text:用默认应用打开")).toBe(0);
});

test("a server that stops answering still says so on the home list", async () => {
  const app = await open("../../App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, ...SITUATIONS["server-unreachable"].storage },
    network: { ...NETWORK, ...SITUATIONS["server-unreachable"].network },
  });
  await app.waitFor("connection-notice");
  await app.waitFor("phone-home");
});

test("onboarding on a phone keeps to the steps a phone has", async () => {
  const app = await phone();
  await app.press("phone-drawer-btn");
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.press("settings-nav-general");
  await app.waitUntil(() => app.count("phone-settings") === 0);
  await app.waitFor("reopen-onboarding-btn");
  await app.press("reopen-onboarding-btn");
  await app.waitFor("onboarding-overlay");
  const page = app.layout("onboarding-overlay")!;
  const next = app.layout("onboard-next-btn")!;
  expect(next.x + next.width <= page.x + page.width).toBe(true);
  await app.press("onboard-next-btn");
  await app.waitFor("onboarding-tools-step");
  await app.press("onboard-next-btn");
  await app.waitUntil(() => app.count("onboarding-overlay") === 0);
  await app.waitFor("phone-settings-general");
});

test("signing out and in again starts on the home list", async () => {
  const app = await phone();
  await app.press("phone-drawer-btn");
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.press("settings-nav-general");
  await app.waitUntil(() => app.count("phone-settings") === 0);
  await app.waitFor("text:退出");
  await app.press("text:退出");
  await app.waitFor("pairing-view");
  await app.press("text:设备令牌");
  await app.type("pairing-url-input", "https://cairn.test");
  await app.type("pairing-token-input", "t");
  await app.press("pairing-confirm");
  await app.waitFor("phone-home");
  expect(app.count("phone-settings")).toBe(0);
});

test("the phone home shows the 3-segment capsule dock and switches Chat, Tasks, and Tabs tabs", async () => {
  const app = await phone({ dark: true });
  await app.waitFor("phone-tab-dock");
  expect(app.count("phone-tab-chat")).toBe(1);
  expect(app.count("phone-tab-tasks")).toBe(1);
  expect(app.count("phone-tab-tabs")).toBe(1);
  expect(app.count("phone-ask")).toBe(0);
  expect(app.count("phone-sessions")).toBe(1);
  const chatBox = app.layout("phone-tab-chat")!;
  const tasksBox = app.layout("phone-tab-tasks")!;
  const makeBox = app.layout("phone-tab-tabs")!;
  const sessionsBox = app.layout("phone-sessions")!;
  expect(chatBox.height >= 44).toBe(true);
  expect(tasksBox.height >= 44).toBe(true);
  expect(makeBox.height >= 44).toBe(true);
  expect(sessionsBox.width >= 50 && sessionsBox.height >= 50).toBe(true);
  expect(app.count("phone-tab-view-chat")).toBe(1);

  await app.press("phone-tab-tasks");
  await app.waitFor("phone-tab-view-tasks");

  await app.press("phone-tab-tabs");
  await app.waitFor("phone-tab-view-tabs");

  await app.press("phone-tab-chat");
  await app.waitFor("phone-tab-view-chat");

  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  await app.press("phone-sessions-close");
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);
});
