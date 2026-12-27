import { expect, open, test } from "nsh/test";

const BRIDGE = "http://127.0.0.1:4100";

function buildBootstrap(osPlatform: string) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "en" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
    todos: [],
    machines: [
      {
        id: "m-self",
        name: osPlatform === "win32" ? "Windows Desktop" : osPlatform === "linux" ? "Ubuntu Box" : "MacBook Pro",
        hostname: "dev-box.local",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform,
          desktop: { ready: osPlatform === "linux", reason: osPlatform === "linux" ? undefined : "not-installed", nextStep: osPlatform === "linux" ? null : "install" },
        },
      },
    ],
    chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  };
}

async function runUnifiedFlow(platform: "windows" | "linux" | "macos", osPlatform: string, captureShots = false) {
  const app = await open("./App.tsx", {
    platform,
    colorScheme: "light",
    width: 1180,
    height: 760,
    clock: {},
    modules: {
      os: { homedir: () => "/nobody" },
      nsh: {
        "Notifications.permission": async () => "default",
        "Notifications.requestPermission": async () => "granted",
        openUrl: async () => ({ opened: true }),
      },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: BRIDGE, token: "key" }),
        "LocalHost.stop": async () => {},
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: { status: 200, body: { origin: "http://127.0.0.1:5001", serverRunning: true, lastBootError: null } },
      "GET *api/bootstrap": { status: 200, body: buildBootstrap(osPlatform) },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-self" } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
    },
  });

  await app.waitFor("welcome");
  expect(app.shows("pairing-this-computer-btn")).toBe(true);
  expect(app.shows("pairing-use-server-btn")).toBe(true);
  if (captureShots) await app.screenshot("dist/nsh-screenshots/01-onboarding-welcome.png").catch(() => undefined);

  await app.press("pairing-this-computer-btn");
  await app.waitFor("onboarding-overlay");
  await app.waitFor("provider-choice-api");

  for (let i = 0; i < 5; i += 1) {
    expect(app.shows(`onboard-step-dot-${i}`)).toBe(true);
  }
  expect(app.shows("onboard-step-dot-5")).toBe(false);

  await app.press("onboard-back-btn");
  await app.waitFor("welcome");
  await app.press("onboard-next-btn");
  await app.waitFor("provider-choice-api");

  await app.press("onboard-next-btn");
  await app.waitFor("onboarding-tools-step");

  await app.press("onboard-next-btn");
  await app.waitFor("cua-permissions-card");
  await app.waitFor("onboard-grant-notifications");
  if (captureShots) await app.screenshot("dist/nsh-screenshots/02-onboarding-permissions.png").catch(() => undefined);

  await app.press("onboard-next-btn");
  await app.waitFor("onboarding-start-step");
  if (captureShots) await app.screenshot("dist/nsh-screenshots/03-onboarding-start.png").catch(() => undefined);

  await app.press("onboard-next-btn");
  await app.waitUntil(() => !app.shows("onboarding-overlay"));
  await app.waitFor("sidebar");
}

test("Windows runs the unified 5-step desktop onboarding flow (welcome -> models -> tools -> permissions -> start)", async () => {
  await runUnifiedFlow("windows", "win32", true);
});

test("Linux runs the identical 5-step desktop onboarding flow", async () => {
  await runUnifiedFlow("linux", "linux", false);
});

test("macOS runs the identical 5-step desktop onboarding flow", async () => {
  await runUnifiedFlow("macos", "darwin", false);
});
