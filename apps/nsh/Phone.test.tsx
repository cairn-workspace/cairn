import { type App, expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN, SITUATIONS } from "./feature-map/world";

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

test("Make artifact center shows warm hero, filters categories, opens preview, and persists dismiss", async () => {
  const makeNetwork = {
    ...NETWORK,
    "GET *api/threads/*/design": {
      status: 200,
      body: {
        pages: [
          { fileName: "Cairn on Terminal-Bench 4.1.html", kind: "page", current: { id: "art-page-1", attachmentId: "page-1", seq: 2 } },
          { fileName: "reframe-SKILL.md", kind: "page", current: { id: "art-doc-1", attachmentId: "doc-1", seq: 1 } },
          { fileName: "sharpen.skill", kind: "page", current: { id: "art-code-1", attachmentId: "code-1", seq: 1 } },
          { fileName: "deploy-worker.ts", kind: "page", current: { id: "art-code-2", attachmentId: "code-2", seq: 1 } },
        ],
      },
    },
  };
  const app = await open("./App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: SIGNED_IN,
    network: makeNetwork,
  });
  await app.waitFor("nav-make");
  await app.press("nav-make");
  await app.waitFor("phone-make");
  await app.waitFor("phone-make-hero");
  await app.waitFor("phone-make-featured-art-page-1");
  await app.waitFor("phone-make-row-art-doc-1");
  await app.waitFor("phone-make-row-art-code-1");

  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    await app.wait(250);
    await app.screenshot("dist/nsh-screenshots/phone-make-dark.png");
  }

  await app.press("phone-make-filter-code");
  await app.waitUntil(() => app.count("phone-make-row-art-doc-1") === 0);
  expect(app.count("phone-make-featured-art-code-1")).toBe(1);
  expect(app.count("phone-make-row-art-code-2")).toBe(1);

  await app.press("phone-make-filter-docs");
  await app.waitFor("phone-make-featured-art-doc-1");
  expect(app.count("phone-make-featured-art-code-1")).toBe(0);

  await app.press("phone-make-filter-all");
  await app.waitFor("phone-make-featured-art-page-1");

  await app.press("phone-make-more-art-page-1");
  await app.waitFor("phone-menu");
  expect(app.count("text:分享")).toBe(1);
  expect(app.count("text:复制链接")).toBe(1);
  expect(app.count("text:用默认应用打开")).toBe(0);
  await app.press("text:预览");
  await app.waitFor("right-panel");
  await app.press("phone-back");
  await app.waitUntil(() => app.count("right-panel") === 0);

  await app.press("phone-make-hero-dismiss");
  await app.waitUntil(() => app.count("phone-make-hero") === 0);

  await app.press("phone-make-menu");
  await app.waitUntil(() => app.count("phone-make") === 0);
  await app.waitFor("phone-home");

  await app.press("nav-make");
  await app.waitFor("phone-make");
  expect(app.count("phone-make-hero")).toBe(0);
});
