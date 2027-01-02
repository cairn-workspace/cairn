import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

test("Browser MCP summary row opens per-machine submenu with pairing code and Recheck", async () => {
  let recheckCalls = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [
            {
              id: "m-pair",
              name: "Mac mini",
              hostname: "mac-mini.local",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                ownBrowserStatus: { state: "pairing", pairingCode: "482 913" },
              },
            },
            {
              id: "m-ready",
              name: "Studio Mac",
              hostname: "studio.local",
              kind: "remote",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                ownBrowser: true,
                ownBrowserStatus: { state: "connected" },
              },
            },
          ],
        },
      },
      "POST *api/machines/m-pair/own-browser/check": () => {
        recheckCalls += 1;
        return { status: 202, body: { ok: true } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-pair" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("browser-mcp-summary-row");
  await app.screenshot("dist/nsh-screenshots/01-own-browser-summary.png").catch(() => {});
  await app.press("browser-mcp-summary-row");
  await app.waitFor("browser-mcp-submenu");
  await app.waitFor("browser-mcp-pairing-code");
  await app.screenshot("dist/nsh-screenshots/02-own-browser-submenu-pairing.png").catch(() => {});
  expect(app.texts().join(" ")).toContain("482 913");
  await app.press("browser-mcp-recheck-btn");
  expect(recheckCalls).toBe(1);
});
