import { test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const HOST_URL = "https://mac-mini.tail-demo.example.com";

test("browser omnibox search and tab close button positions", async () => {
  setLocale("zh-CN");
  const browserActions: Array<Record<string, unknown>> = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        url: HOST_URL,
        token: "tok-demo",
        source: "remote",
        name: "Mac mini",
      }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Ian" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [
            {
              id: "m-self",
              name: "Mac mini",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                desktop: { ready: true, screenLocked: false },
              },
            },
          ],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/computers*": {
        status: 200,
        body: {
          computers: [
            {
              id: "b-mac",
              kind: "browser",
              scopeKey: "browser:machine-m-self",
              state: "running",
              machine: { id: "m-self", name: "Mac mini", online: true },
              activity: null,
            },
          ],
        },
      },
      "POST *api/teams/team-demo/computers/*/screen": {
        status: 200,
        body: { path: "/ws/screen/b-mac-1", wsProtocols: [] },
      },
      "POST *api/teams/team-demo/computers/*/browser-action": (req) => {
        const parsed = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
        browserActions.push(parsed);
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("workspace-root");
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("browser-toolbar");
  await app.waitFor("browser-blank-overlay");
  await app.wait(300);

  await captureStep(app.window("main"), "01-single-tab-blank", {
    label: "单标签页空白初始态",
  });

  await app.clear("browser-url-input");
  await app.type("browser-url-input", "123");
  await app.keyboard.press("enter");
  await app.waitUntil(() => browserActions.length >= 1);
  await app.wait(350);
  console.log("[omnibox-action-123]", JSON.stringify(browserActions[0]));

  await captureStep(app.window("main"), "02-after-enter-123", {
    label: "地址栏输入 123 回车后的显示与跳转地址",
  });

  await app.press("browser-tab-new");
  await app.waitFor("browser-tab-t2");
  await app.wait(350);

  const layout = {
    toolbar: app.layout("browser-toolbar"),
    tab1Wrap: app.layout("browser-tab-wrap-t1"),
    tab1Button: app.layout("browser-tab-t1"),
    tab1Close: app.layout("browser-tab-close-t1"),
    tab2Wrap: app.layout("browser-tab-t2"),
    tab2Close: app.layout("browser-tab-close-t2"),
    urlInput: app.layout("browser-url-input"),
    reload: app.layout("browser-nav-reload"),
    tabNew: app.layout("browser-tab-new"),
  };
  console.log("[tab-layout]", JSON.stringify(layout));

  await captureStep(app.window("main"), "03-two-tabs-compact", {
    label: "新建第二个标签页（默认右栏宽度）",
  });

  await app.press("right-expand-btn");
  await app.wait(400);
  const expandedLayout = {
    toolbar: app.layout("browser-toolbar"),
    tab1Wrap: app.layout("browser-tab-wrap-t1"),
    tab1Button: app.layout("browser-tab-t1"),
    tab1Close: app.layout("browser-tab-close-t1"),
    tab2Wrap: app.layout("browser-tab-t2"),
    tab2Close: app.layout("browser-tab-close-t2"),
    urlInput: app.layout("browser-url-input"),
    reload: app.layout("browser-nav-reload"),
    tabNew: app.layout("browser-tab-new"),
  };
  console.log("[tab-layout-expanded]", JSON.stringify(expandedLayout));

  await captureStep(app.window("main"), "04-two-tabs-expanded", {
    label: "新建第二个标签页（展开全宽顶栏）",
  });
});
