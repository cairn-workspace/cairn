import { expect, open, test } from "nsh/test";
import {
  DEFAULT_CLOSE_BEHAVIOR,
  normalizeCloseBehavior,
  resolveApplicationQuitMode,
  resolveMainWindowCloseAction,
} from "./src/lib/close-behavior";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

function openDesktopApp(
  extraStorage: Record<string, string> = {},
  desktopOverrides?: Record<string, unknown>,
) {
  return open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      ...extraStorage,
    },
    ...(desktopOverrides ? { modules: { "nsh/desktop": desktopOverrides } } : {}),
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
}

test("close-button policy defaults to tray when available and quits when configured or tray unavailable", () => {
  expect(DEFAULT_CLOSE_BEHAVIOR).toBe("tray");
  expect(normalizeCloseBehavior(undefined)).toBe("tray");
  expect(normalizeCloseBehavior("unknown")).toBe("tray");
  expect(normalizeCloseBehavior("quit")).toBe("quit");

  expect(resolveMainWindowCloseAction({ behavior: "tray", trayAvailable: true })).toBe("tray");
  expect(resolveMainWindowCloseAction({ behavior: "quit", trayAvailable: true })).toBe("quit");
  expect(resolveMainWindowCloseAction({ behavior: "tray", trayAvailable: false })).toBe("quit");

  expect(resolveApplicationQuitMode({ behavior: "tray", trayAvailable: true })).toBe("explicit");
  expect(resolveApplicationQuitMode({ behavior: "quit", trayAvailable: true })).toBe("lastWindowClosed");
  expect(resolveApplicationQuitMode({ behavior: "tray", trayAvailable: false })).toBe("lastWindowClosed");
});

test("Settings General shows close-button behavior defaulting to minimize to tray and persists quit selection", async () => {
  const app = await openDesktopApp();
  await app.waitFor("sidebar-collapse-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-general");
  await app.press("settings-nav-general");
  await app.waitFor("close-behavior-picker");
  await app.scroll("close-behavior-picker", 600);
  expect(app.shows("关闭窗口时")).toBe(true);
  expect(app.shows("最小化到托盘")).toBe(true);
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7687-close-behavior-01-tray-default.png").catch(() => undefined);

  await app.press("close-behavior-picker");
  expect(app.menu()?.map((entry) => entry.label)).toEqual(["最小化到托盘", "退出应用"]);
  await app.chooseMenuItem("退出应用");
  await app.waitUntil(() => app.storage()[STORAGE_KEYS.CLOSE_BEHAVIOR] === "quit");
  expect(app.shows("退出应用")).toBe(true);
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7687-close-behavior-02-quit-selected.png").catch(() => undefined);
});

test("closing main window minimizes to tray by default and quits when persisted setting is quit", async () => {
  const trayQuitModes: string[] = [];
  let trayQuitCalls = 0;
  const trayApp = await openDesktopApp({}, {
    "Application.setQuitMode": (mode: string) => void trayQuitModes.push(mode),
    "Application.quit": () => {
      trayQuitCalls += 1;
    },
  });
  await trayApp.waitFor("sidebar-collapse-btn");
  await trayApp.waitUntil(() => trayQuitModes.at(-1) === "explicit");
  await trayApp.window("main").pressClose();
  expect(trayQuitCalls).toBe(0);
  expect(trayApp.windowIds()).not.toContain("main");

  const quitModes: string[] = [];
  let quitCalls = 0;
  const quitApp = await openDesktopApp(
    { [STORAGE_KEYS.CLOSE_BEHAVIOR]: "quit" },
    {
      "Application.setQuitMode": (mode: string) => void quitModes.push(mode),
      "Application.quit": () => {
        quitCalls += 1;
      },
    },
  );
  await quitApp.waitFor("sidebar-collapse-btn");
  await quitApp.waitUntil(() => quitModes.at(-1) === "lastWindowClosed");
  await quitApp.keyboard.press("mod+,");
  await quitApp.waitFor("settings-nav-general");
  await quitApp.press("settings-nav-general");
  await quitApp.waitFor("close-behavior-picker");
  expect(quitApp.shows("退出应用")).toBe(true);
  await quitApp.window("main").pressClose();
  expect(quitCalls).toBe(1);
});
