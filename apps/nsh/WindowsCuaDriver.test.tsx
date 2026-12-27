import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

function buildBootstrap(desktop: Record<string, unknown>, osPlatform: string) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "en" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [
      {
        id: "m-self",
        name: osPlatform === "win32" ? "Windows Desktop" : osPlatform === "linux" ? "Ubuntu Box" : "MacBook Pro",
        hostname: "dev-box.local",
        kind: "local",
        online: true,
        capabilities: { osPlatform, desktop },
      },
    ],
  };
}

test("Windows CUA Driver card hides macOS TCC rows and supports 3-state install (error -> retry -> ready)", async () => {
  let installCalls = 0;
  let desktopState: Record<string, unknown> = {
    ready: false,
    reason: "not-installed",
    detail: "cua-driver.exe is not installed on this Windows computer",
    nextStep: "install",
    install: { auto: true, command: "irm https://cua.ai/driver/install.ps1 | iex" },
  };

  const app = await open("./App.tsx", {
    platform: "windows",
    colorScheme: "light",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: buildBootstrap(desktopState, "win32") }),
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-self" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
      "POST *api/machines/m-self/desktop/install": () => {
        installCalls += 1;
        if (installCalls === 1) {
          return { status: 500, body: { error: "runner install failed" } };
        }
        desktopState = { ready: true, nextStep: null };
        return { status: 202, body: { ok: true } };
      },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("cua-permissions-card");

  expect(app.shows("cua-grant-accessibility")).toBe(false);
  expect(app.shows("cua-grant-screen")).toBe(false);
  expect(app.shows("cua-install-cua")).toBe(true);

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR;
  if (shotDir) await app.screenshot(`${shotDir}/windows-cua-missing.png`);

  await app.press("cua-install-cua");
  await app.waitFor("cua-install-error");
  expect(installCalls).toBe(1);

  await app.press("cua-install-cua");
  await app.waitUntil(() => installCalls === 2);
  await app.waitUntil(() => !app.shows("cua-install-error"));
  await app.waitUntil(() => !app.shows("cua-install-cua"));
  expect(app.texts().join(" ")).toMatch(/Ready|可以使用/);

  if (shotDir) await app.screenshot(`${shotDir}/windows-cua-ready.png`);
});

test("Linux CUA Driver card hides macOS TCC rows and reflects ready desktop-stream-probe status", async () => {
  const app = await open("./App.tsx", {
    platform: "linux",
    colorScheme: "light",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: buildBootstrap({ ready: true, nextStep: null }, "linux") }),
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-self" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("cua-permissions-card");

  expect(app.shows("cua-grant-accessibility")).toBe(false);
  expect(app.shows("cua-grant-screen")).toBe(false);
  expect(app.shows("cua-install-cua")).toBe(false);
  expect(app.texts().join(" ")).toMatch(/Ready|可以使用/);
});
