import { expect, test } from "nsh/test";
import { buildSearchItems } from "../../src/lib/search-items";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
};

const launch = (appInfo?: { development: boolean }) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    ...(appInfo
      ? {
          modules: {
            nsh: {
              appInfo: { id: "dev.cairn.nsh", name: "Cairn", version: "0.1.9227", build: 9227, ...appInfo },
            },
          },
        }
      : {}),
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

test("buildSearchItems omits onboarding action outside development builds", () => {
  const prod = buildSearchItems({ todos: [], projects: [], scope: "actions", searching: false, inTask: false, includeDevActions: false });
  const dev = buildSearchItems({ todos: [], projects: [], scope: "actions", searching: false, inTask: false, includeDevActions: true });
  expect(prod.some((i) => i.id === "action:onboarding")).toBe(false);
  expect(dev.some((i) => i.id === "action:onboarding")).toBe(true);
});

test("release builds hide onboarding reopen in Settings and Command palette", async () => {
  const app = await launch({ development: false });
  await app.waitFor("sidebar");
  await app.keyboard.press("mod+k");
  await app.waitFor("search-palette-overlay");
  await app.type("搜索内容", "引导");
  expect(app.texts().some((t) => t.includes("重新体验引导流程"))).toBe(false);
  await app.keyboard.press("escape");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("search-palette-overlay"));
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-general");
  await app.press("settings-nav-general");
  await app.waitFor("close-behavior-picker");
  expect(app.shows("reopen-onboarding-btn")).toBe(false);
});

test("development builds keep onboarding reopen in Settings and Command palette", async () => {
  const app = await launch({ development: true });
  await app.waitFor("sidebar");
  await app.keyboard.press("mod+k");
  await app.waitFor("search-palette-overlay");
  await app.type("搜索内容", "引导");
  await app.waitFor("text:重新体验引导流程");
  await app.keyboard.press("escape");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("search-palette-overlay"));
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-general");
  await app.press("settings-nav-general");
  await app.waitFor("reopen-onboarding-btn");
});

test("uncompleted onboarding opens after connecting on a post-update launch", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APP_VERSION]: "0.1.9",
      [STORAGE_KEYS.ONBOARDING_DONE]: "",
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("onboarding-overlay", { timeout: 5000 });
});
