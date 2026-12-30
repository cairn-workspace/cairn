import { platform } from "nsh";
import { expect, test } from "nsh/test";
import { openChinese as open } from "../test/open-app";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

const OUT_DIR = "dist/nsh-screenshots";
const OS = platform.os === "windows" ? "windows" : "macos";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [
    { id: "w1", title: "确认发布窗口", projectId: "p1", section: "needs_input", phase: "waiting", lastRunAt: 5 },
    { id: "d1", title: "修复登录跳转", projectId: "p1", section: "resolved", phase: "done", lastRunAt: 9 },
  ],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

const launch = (colorScheme: "light" | "dark", paired: boolean) =>
  open("../App.tsx", {
    platform: OS,
    width: 1280,
    height: 820,
    colorScheme,
    storage: paired
      ? { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }) }
      : { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": paired ? { status: 200, body: BOOTSTRAP } : { status: 401, body: { error: "Unauthorized" } },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

const saveShot = async (app: Awaited<ReturnType<typeof launch>>, name: string) => {
  await app.wait(500);
  const bytes = await app.screenshot(`${OUT_DIR}/${name}`);
  expect(bytes.byteLength).toBeGreaterThan(1024);
};

test("capture welcome light", async () => {
  const app = await launch("light", false);
  await app.waitFor("pairing-view", { timeout: 15000 });
  await saveShot(app, "01-welcome-light.png");
});

test("capture welcome dark", async () => {
  const app = await launch("dark", false);
  await app.waitFor("pairing-view", { timeout: 15000 });
  await saveShot(app, "02-welcome-dark.png");
});

test("capture start page light", async () => {
  const app = await launch("light", true);
  await app.waitFor("start-page", { timeout: 15000 });
  await saveShot(app, "03-start-light.png");
});

test("capture start page dark", async () => {
  const app = await launch("dark", true);
  await app.waitFor("start-page", { timeout: 15000 });
  await saveShot(app, "04-start-dark.png");
});

test("capture settings models light", async () => {
  const app = await launch("light", true);
  await app.waitFor("start-page", { timeout: 15000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models", { timeout: 10000 });
  await app.press("settings-nav-models");
  await saveShot(app, "05-settings-models-light.png");
});
