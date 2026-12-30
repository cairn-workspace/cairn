import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";

const BRIDGE = "http://127.0.0.1:4100";
const BOOTSTRAP = {
  teamId: "t",
  user: { id: "u1", name: "Alex Chen" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
};

type Permission = "default" | "granted" | "denied";

async function firstRun(answer: Permission = "granted", start: Permission = "default", storage: Record<string, string> = {}, size = { width: 1106, height: 728 }) {
  const seen: string[] = [];
  const asked: string[] = [];
  const opened: string[] = [];
  let permission = start;
  let resolvePermission: ((next: Permission) => void) | null = null;
  const app = await open("../../App.tsx", {
    platform: "macos",
    ...size,
    clock: {},
    storage,
    modules: {
      os: { homedir: () => "/nobody" },
      nsh: {
        "Notifications.permission": async () => permission,
        "Notifications.requestPermission": () => {
          asked.push(app.shows("onboard-grant-notifications") ? "in its step" : "too early");
          return new Promise<Permission>((resolve) => {
            resolvePermission = (next) => {
              permission = next;
              resolve(next);
            };
          });
        },
        openUrl: async (url: string) => {
          opened.push(url);
          return { opened: true };
        },
      },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: BRIDGE, token: "key" }),
        "LocalHost.stop": async () => {},
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: { status: 200, body: { origin: "http://127.0.0.1:5001", serverRunning: true, lastBootError: null } },
      "GET *api/bootstrap": () => {
        if (storage[STORAGE_KEYS.HOST]) return { status: 200, body: BOOTSTRAP, delay: 300 };
        for (const id of ["welcome", "sidebar", "onboarding-overlay"]) if (app.shows(id)) seen.push(id);
        return { status: 200, body: BOOTSTRAP };
      },
      "GET *api/conversations/*": () => {
        if (!storage[STORAGE_KEYS.HOST] && app.shows("sidebar")) seen.push("sidebar");
        return { status: 200, body: { messages: [] } };
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  const toPermissions = async () => {
    await app.waitFor("welcome");
    await app.press("pairing-this-computer-btn");
    await app.waitFor("onboarding-overlay");
    await app.press("onboard-next-btn");
    await app.press("onboard-next-btn");
    await app.waitFor("onboard-grant-notifications");
  };
  const finishPermission = (next: Permission = answer) => {
    const resolve = resolvePermission;
    resolvePermission = null;
    resolve?.(next);
  };
  return { app, seen, asked, opened, toPermissions, finishPermission };
}

test("starting goes from the first page straight to the guide, never past the main window", async () => {
  const { app, seen } = await firstRun();
  await app.waitFor("welcome");
  await app.press("pairing-this-computer-btn");
  await app.waitFor("onboarding-overlay");
  await app.wait(500);
  expect(seen).toEqual(["welcome"]);
  expect(app.shows("sidebar")).toBe(false);
});

test("a guide left unfinished comes back without the main window before it", async () => {
  const { app } = await firstRun("granted", "default", { [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t" }) });
  expect(app.shows("first-run-wait")).toBe(true);
  expect(app.shows("sidebar")).toBe(false);
  await app.waitFor("onboarding-overlay");
  expect(app.shows("first-run-wait")).toBe(false);
});

test("the system asks about notifications only when its button is pressed", async () => {
  const { app, asked, opened, toPermissions, finishPermission } = await firstRun();
  await toPermissions();
  expect(asked).toEqual([]);
  const pressPromise = app.press("onboard-grant-notifications");
  try {
    await app.waitFor("text:请在屏幕右上角的系统提示里选「允许」");
    expect(asked).toEqual(["in its step"]);
    finishPermission();
    await pressPromise;
    await app.waitUntil(() => !app.shows("onboard-grant-notifications"));
    expect([asked.length, opened.length]).toEqual([1, 0]);
  } finally {
    finishPermission();
  }
});

test("notifications turned off open Cairn's own page in System Settings", async () => {
  const { app, asked, opened, toPermissions } = await firstRun("denied", "denied");
  await toPermissions();
  await app.press("onboard-grant-notifications");
  await app.waitUntil(() => opened.length === 1);
  expect(opened).toEqual(["x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=dev.cairn.nsh"]);
  expect(asked).toEqual([]);
});

test("in the smallest window every step starts below the title bar and keeps its buttons in view", async () => {
  const { app } = await firstRun("granted", "default", {}, { width: 920, height: 600 });
  await app.waitFor("welcome");
  expect(app.layout("welcome-scene")!.y >= 48).toBe(true);
  const server = app.layout("pairing-use-server-btn")!;
  expect(server.y + server.height <= 600).toBe(true);
  await app.press("pairing-this-computer-btn");
  await app.waitFor("onboarding-overlay");
  for (const title of ["接入你的模型", "接入常用工具", "允许 Cairn 操作本机", "准备就绪"]) {
    await app.waitFor(`text:${title}`);
    await app.wait(400);
    expect(app.layout(`text:${title}`)!.y >= 48).toBe(true);
    const next = app.layout("onboard-next-btn")!;
    expect(next.y + next.height <= 600).toBe(true);
    if (title !== "准备就绪") await app.press("onboard-next-btn");
  }
});
