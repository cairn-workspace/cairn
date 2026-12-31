import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const LOCAL_SERVER = "http://127.0.0.1:8787";
const OWNER_TOKEN = "a".repeat(64);

const BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Ada Lovelace", displayName: "Ada Lovelace" },
  projects: [{ id: "p1", name: "cairn", icon: "folder", color: null }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [
    { id: "m1", name: "MacBook Pro", kind: "local", online: true, os: "darwin", arch: "arm64" },
  ],
};

async function openPolishSettings(colorScheme: "light" | "dark") {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme,
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        id: "local-embedded",
        name: "这台电脑",
        url: LOCAL_SERVER,
        token: OWNER_TOKEN,
        source: "this-computer",
      }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/teams/team-demo/projects*": { status: 200, body: BOOTSTRAP.projects },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/teams/team-demo/apps": { status: 200, body: { connectors: [] } },
      "GET *api/remote/routes": {
        status: 200,
        body: {
          environmentId: "env-local-1",
          routes: [
            { kind: "lan", url: "http://192.168.1.20:8787" },
            { kind: "tailnet", url: "https://mac-mini.tail123.ts.net" },
            { kind: "lan", url: "http://10.0.0.55:8787" },
          ],
        },
      },
      "GET *api/remote/devices": { status: 200, body: [] },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  return app;
}

test("Machines and Connections & Migration stay separate with deduplicated controls and folded secondary routes", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await openPolishSettings("light");

  await app.waitFor("settings-nav-machines");
  await app.waitFor("settings-nav-skills");
  await app.waitFor("settings-nav-automations");

  await app.press("settings-nav-machines");
  await app.waitFor("machines-refresh");
  await app.wait(600);
  await app.screenshot(`${shotDir}/01-machines-light.png`).catch(() => undefined);

  await app.press("settings-nav-advanced");
  await app.press("settings-nav-remote");
  await app.waitFor("remote-access-subtitle");
  await app.waitFor("remote-add-device-btn");
  await app.waitFor("remote-access-guide-btn");

  expect(app.shows("pairing-new")).toBe(false);

  const foldedTexts = app.texts();
  expect(foldedTexts).toContain("数据位置：本机");
  expect(foldedTexts.filter((line) => line === "本机")).toHaveLength(0);
  expect(foldedTexts.join(" ")).not.toContain("点右上角 + 添加");
  expect(foldedTexts.join(" ")).toContain("使用上方「配对新设备」连接手机或其他电脑");

  expect(foldedTexts).toContain("https://mac-mini.tail123.ts.net");
  expect(foldedTexts).toContain("http://192.168.1.20:8787");
  expect(foldedTexts).not.toContain("http://10.0.0.55:8787");
  await app.waitFor("remote-more-routes-toggle");

  await app.wait(600);
  await app.screenshot(`${shotDir}/02-remote-folded-light.png`).catch(() => undefined);

  await app.press("remote-more-routes-toggle");
  await app.waitFor("text:http://10.0.0.55:8787");
  await app.wait(400);
  await app.screenshot(`${shotDir}/03-remote-expanded-light.png`).catch(() => undefined);
});

test("Connections & Migration renders cleanly in dark mode", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await openPolishSettings("dark");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-remote");
  await app.waitFor("remote-add-device-btn");
  await app.waitFor("remote-more-routes-toggle");
  await app.wait(600);
  await app.screenshot(`${shotDir}/04-remote-dark.png`).catch(() => undefined);
});
