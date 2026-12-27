import { expect, open, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const BRIDGE = "http://127.0.0.1:4299";
const LOCAL_URL = "http://127.0.0.1:5201";
const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const LOCAL_HOST = { id: "this-computer", name: "This computer", url: "", token: "this-computer", source: "this-computer" };

async function openBootHarness(initial: {
  runnerStarting: boolean;
  runnerRunning: boolean;
  lastBootError?: { message: string } | null;
  trayRunner?: "starting" | "on" | "failed" | "off" | null;
}) {
  const state = {
    runnerStarting: initial.runnerStarting,
    runnerRunning: initial.runnerRunning,
    lastBootError: initial.lastBootError ?? null,
    trayRunner: initial.trayRunner ?? (initial.runnerStarting ? "starting" : initial.runnerRunning ? "on" : "failed"),
    machineOnline: initial.runnerRunning,
  };
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify(LOCAL_HOST),
      [STORAGE_KEYS.HOSTS]: JSON.stringify([LOCAL_HOST]),
    },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: BRIDGE, token: "bridge-tok" }),
        "LocalHost.stop": async () => {},
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: () => ({
        status: 200,
        body: {
          origin: LOCAL_URL,
          serverRunning: true,
          runnerRunning: state.runnerRunning,
          runnerStarting: state.runnerStarting,
          lastBootError: state.lastBootError,
        },
      }),
      [`GET ${BRIDGE}/host/tray`]: () =>
        state.trayRunner === null
          ? { status: 503, body: { error: "starting" } }
          : {
              status: 200,
              body: {
                runner: state.trayRunner,
                keepAwake: "system",
                lidClosedAvailable: true,
                activeHostId: "local",
                activeOrigin: LOCAL_URL,
                machineId: state.machineOnline ? "m-local" : null,
              },
            },
      [`GET ${BRIDGE}/host/awake`]: {
        status: 200,
        body: { mode: "off", runnerActive: false, active: false, keepAwake: "system" },
      },
      [`GET ${BRIDGE}/host/macos-unlock`]: {
        status: 200,
        body: { supported: true, enabled: false, username: null, defaultUsername: "ian" },
      },
      [`GET ${BRIDGE}/host/events`]: { status: 200, body: "" },
      [`POST ${BRIDGE}/host/presence/*`]: { status: 200, body: { ok: true, status: 200 } },
      [`GET ${LOCAL_URL}/api/bootstrap*`]: () => ({
        status: 200,
        body: {
          teamId: "team-a",
          user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "en" },
          projects: [{ id: "p-a", name: "cairn", icon: "cloud", color: "teal", baseBranch: "main" }],
          todos: [],
          machines: state.machineOnline
            ? [{ id: "m-local", name: "Mac mini", kind: "local", online: true, acceptsAutoDispatch: true }]
            : [],
          chiefThreads: [{ id: "coord-a", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-a", chief: {} },
        },
      }),
      [`GET ${LOCAL_URL}/api/conversations/*`]: { status: 200, body: { messages: [] } },
      [`GET ${LOCAL_URL}/api/teams/*/accounts*`]: { status: 200, body: { accounts: [] } },
      [`GET ${LOCAL_URL}/api/teams/*/drafts/*`]: { status: 200, body: { content: "", updatedAt: null } },
      [`GET ${LOCAL_URL}/api/oar/sessions*`]: { status: 200, body: { sessions: [] } },
      [`POST ${LOCAL_URL}/api/teams/*/presence`]: { status: 200, body: { ok: true } },
    },
  });
  await app.waitFor("composer-input");
  return { app, state };
}

test("cold boot shows Connecting while local runner is starting and transitions to Running when online", async () => {
  const { app, state } = await openBootHarness({
    runnerStarting: true,
    runnerRunning: false,
    trayRunner: null,
  });

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  await app.waitFor("local-host-controls");
  await app.waitUntil(() => app.texts().join(" ").includes("Connecting…"));
  expect(app.texts().join(" ")).not.toContain("Disconnected");
  await app.screenshot(`${SHOT_DIR}/01-settings-connecting.png`).catch(() => undefined);

  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-runner-status");
  expect(app.texts().join(" ")).toContain("Connecting…");
  expect(app.texts().join(" ")).not.toContain("Disconnected");
  await new Promise((resolve) => setTimeout(resolve, 1200));

  state.runnerStarting = false;
  state.runnerRunning = true;
  state.trayRunner = "on";
  state.machineOnline = true;

  await app.keyboard.press("mod+shift+s");
  await app.keyboard.press("mod+shift+s");
  await app.waitUntil(() => app.texts().join(" ").includes("Running"));
  expect(app.texts().join(" ")).not.toContain("Disconnected");
  await app.screenshot(`${SHOT_DIR}/02-settings-online.png`).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1200));
});

test("failed startup shows Disconnected when runner is neither starting nor running", async () => {
  const { app } = await openBootHarness({
    runnerStarting: false,
    runnerRunning: false,
    lastBootError: { message: "runner failed" },
    trayRunner: "failed",
  });

  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-runner-status");
  await app.waitUntil(() => app.texts().join(" ").includes("Disconnected"));
  expect(app.texts().join(" ")).not.toContain("Connecting…");
  await app.screenshot(`${SHOT_DIR}/03-failed-disconnected.png`).catch(() => undefined);
});
