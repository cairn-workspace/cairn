import { type App, expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN, SITUATIONS } from "./feature-map/world";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

async function phone(extra: { signedOut?: boolean } = {}): Promise<App> {
  const app = await open("./App.tsx", {
    platform: "ios",
    storage: extra.signedOut ? {} : SIGNED_IN,
    network: extra.signedOut ? { ...NETWORK, "GET *api/bootstrap": { status: 401, body: { error: "Unauthorized" } } } : NETWORK,
    modules: extra.signedOut ? { os: { homedir: () => "/nobody" } } : undefined,
  });
  await app.waitFor(extra.signedOut ? "pairing-view" : "worker-row-t-merge");
  return app;
}

test("a phone starts on one full-width list, not the desktop's columns", async () => {
  const app = await phone();
  expect(app.count("phone-home")).toBe(1);
  expect(app.count("sidebar")).toBe(0);
  expect(app.count("conversation-pane")).toBe(0);
});

test("a project opens its conversation as a page and back returns to the list", async () => {
  const app = await phone();
  await app.press("project-open-p3");
  await app.waitFor("conversation-pane");
  await app.press("phone-back");
  await app.waitUntil(() => app.count("conversation-pane") === 0);
  expect(app.count("phone-home")).toBe(1);
  await app.press("project-open-p3");
  await app.waitFor("conversation-pane");
});

test("a task opens as a page, and leaving it closes its tab", async () => {
  const app = await phone();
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
  await app.press("nav-coordinator");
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
  await app.press("nav-coordinator");
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
});

test("settings open as a list and each section as its own page", async () => {
  const app = await phone();
  await app.press("open-settings-btn");
  await app.waitFor("phone-settings");
  for (const id of ["general", "projects", "usage", "models", "machines", "voice", "automations", "skills", "git", "apps", "web-search", "im", "remote", "secrets"]) {
    await app.press(`settings-nav-${id}`);
    await app.waitFor(`phone-settings-${id}`);
    await app.press("phone-back");
    await app.waitUntil(() => app.count(`phone-settings-${id}`) === 0);
  }
  await app.press("phone-back");
  await app.waitUntil(() => app.count("phone-settings") === 0);
});

test("a phone without a server asks for one", async () => {
  const app = await phone({ signedOut: true });
  await app.waitFor("pairing-url-input");
  expect(app.count("phone-home")).toBe(0);
});

test("search on a phone leaves out what only a desktop has", async () => {
  const app = await phone();
  await app.press("phone-search");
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
  await app.press("nav-coordinator");
  await app.waitFor("message-image-shot-1");
  await app.scroll("conversation-scroll", -2000);
  await app.press("message-image-shot-1");
  await app.waitFor("text:分享");
  expect(app.count("text:用默认应用打开")).toBe(0);
});

test("a server that stops answering still says so on the home list", async () => {
  const app = await open("./App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, ...SITUATIONS["server-unreachable"].storage },
    network: { ...NETWORK, ...SITUATIONS["server-unreachable"].network },
  });
  await app.waitFor("connection-notice");
  await app.waitFor("phone-home");
});

test("onboarding on a phone keeps to the steps a phone has", async () => {
  const app = await phone();
  await app.press("open-settings-btn");
  await app.press("settings-nav-general");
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
  await app.press("open-settings-btn");
  await app.press("settings-nav-general");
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

test("sessions modal lists cross-machine coding sessions, creates folder sessions, and binds repositories in dark mode", async () => {
  let bootstrapCalls = 0;
  const createdProjects: Array<Record<string, unknown>> = [];
  const app = await open("./App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: {
      ...NETWORK,
      "GET *api/bootstrap": (req) => {
        bootstrapCalls += 1;
        const base = NETWORK["GET *api/bootstrap"];
        return typeof base === "function" ? base(req) : base;
      },
      "POST *api/teams/*/projects": (req) => {
        const body = typeof req.body === "string" ? (JSON.parse(req.body) as Record<string, unknown>) : {};
        createdProjects.push(body);
        return { status: 200, body: { id: `p-created-${createdProjects.length}`, ...body } };
      },
    },
  });
  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  await app.waitFor("phone-sessions-close");
  await app.waitFor("phone-sessions-refresh");
  await app.waitFor("phone-sessions-new-folder");
  await app.waitFor("phone-sessions-add-repo");
  await app.waitFor("phone-session-active-t-run");
  await app.waitFor("phone-session-recent-t-merge");

  const closeBox = app.layout("phone-sessions-close")!;
  const refreshBox = app.layout("phone-sessions-refresh")!;
  const folderBox = app.layout("phone-sessions-new-folder")!;
  const repoBox = app.layout("phone-sessions-add-repo")!;
  expect(closeBox.width >= 44 && closeBox.height >= 44).toBe(true);
  expect(refreshBox.width >= 44 && refreshBox.height >= 44).toBe(true);
  expect(folderBox.height >= 44).toBe(true);
  expect(repoBox.height >= 44).toBe(true);

  await app.screenshot("dist/nsh-screenshots/01-ios-sessions-modal-dark.png").catch(() => undefined);

  const beforeRefresh = bootstrapCalls;
  await app.press("phone-sessions-refresh");
  await app.waitUntil(() => bootstrapCalls > beforeRefresh);

  await app.press("phone-sessions-new-folder");
  await app.waitFor("phone-sessions-folder-path");
  await app.screenshot("dist/nsh-screenshots/02-ios-sessions-folder-dark.png").catch(() => undefined);
  await app.type("phone-sessions-folder-path", "~/code/mobile-app");
  await app.press("phone-sessions-folder-submit");
  await app.waitUntil(() => createdProjects.length === 1);
  expect(createdProjects[0]).toMatchObject({
    kind: "local",
    localPath: "~/code/mobile-app",
    localMachineId: "m1",
  });
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);

  await app.press("phone-back");
  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-add-repo");
  await app.press("phone-sessions-add-repo");
  await app.waitFor("phone-sessions-repo-input");
  await app.type("phone-sessions-repo-input", "acme/ios-client");
  await app.press("phone-sessions-repo-submit");
  await app.waitUntil(() => createdProjects.length === 2);
  expect(createdProjects[1]).toMatchObject({
    kind: "github",
    githubRepo: "acme/ios-client",
  });
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);

  await app.press("phone-back");
  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-session-recent-t-merge");
  await app.press("phone-session-recent-t-merge");
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);
  await app.waitFor("right-panel");
});
