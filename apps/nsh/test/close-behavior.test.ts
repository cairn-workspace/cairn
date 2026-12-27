import { expect, open, test } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

function openHeadlessDesktop(
  extraStorage: Record<string, string>,
  desktopOverrides: Record<string, unknown>,
) {
  return open("../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      ...extraStorage,
    },
    modules: { "nsh/desktop": desktopOverrides },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
}

test("closing main window keeps app alive in tray by default and quits when setting is quit", async () => {
  const trayQuitModes: string[] = [];
  let trayQuitCalls = 0;
  const trayApp = await openHeadlessDesktop(
    {},
    {
      "Application.setQuitMode": (mode: string) => void trayQuitModes.push(mode),
      "Application.quit": () => {
        trayQuitCalls += 1;
      },
    },
  );
  await trayApp.waitFor("sidebar-collapse-btn");
  await trayApp.waitUntil(() => trayQuitModes.at(-1) === "explicit");
  await trayApp.window("main").pressClose();
  expect(trayQuitCalls).toBe(0);
  expect(trayApp.quit()).toBe(false);
  expect(trayApp.windowIds()).not.toContain("main");

  const quitModes: string[] = [];
  let quitCalls = 0;
  const quitApp = await openHeadlessDesktop(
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
  await quitApp.window("main").pressClose();
  expect(quitCalls).toBe(1);
});
