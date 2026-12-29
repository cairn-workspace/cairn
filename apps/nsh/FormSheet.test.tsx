import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ignoreClosedWindow = (err: unknown) => {
  if (!String(err).includes("the window is gone")) throw err;
};

async function snap(target: { screenshot: (path: string) => Promise<unknown> }, path: string) {
  try {
    await target.screenshot(path);
  } catch (err) {
    if (!String(err).includes("needs a real platform")) throw err;
  }
}

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
  todos: [],
  machines: [
    {
      id: "mini",
      name: "Studio Mac mini",
      kind: "local",
      online: true,
      capabilities: {
        accounts: {
          codex: { accounts: [], detected: { identity: "alex@example.com" }, canSignIn: true },
        },
      },
    },
  ],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
  skills: [],
};

test("MachineEnrollmentSheet, ShortcutsSheet, and AddProviderSheet share the unified FormSheet shell", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        url: "https://mac-mini.tail-demo.example.com",
        token: "cairn_dev_demo",
        name: "Studio",
      }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [], records: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": {
        status: 200,
        body: {
          enrollments: [
            {
              enrollId: "enr-demo-1",
              name: "studio-mac-mini.local",
              code: "K9P4-M2QX",
              createdAt: Date.now() - 2000,
              expiresAt: Date.now() + 298_000,
            },
          ],
        },
      },
      "GET *api/teams/team-demo/providers": { status: 200, body: [] },
      "GET *api/teams/team-demo/model-routes": { status: 200, body: {} },
      "GET *api/teams/team-demo/models*": { status: 200, body: { models: [] } },
      "GET *accounts*": { status: 200, body: { accounts: {} } },
    },
  });

  await app.waitFor("machine-enrollment-sheet");
  expect(app.shows("machine-enrollment-sheet")).toBe(true);
  expect(app.shows("允许新执行机加入？")).toBe(true);
  expect(app.shows("K9P4-M2QX")).toBe(true);
  await app.press("machine-enrollment-later-btn").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("machine-enrollment-sheet"));
  await pause(400);

  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  expect(app.shows("shortcuts-sheet")).toBe(true);
  expect(app.shows("按 ⌘/ 随时打开")).toBe(true);
  await pause(400);
  const sheetWin = app.windowIds().includes("shortcuts-sheet") ? app.window("shortcuts-sheet") : app;
  await snap(sheetWin, "dist/nsh-screenshots/shortcuts-sheet-top.png");
  await app.scroll("shortcuts-sheet-list", 180).catch(ignoreClosedWindow);
  await pause(300);
  await snap(sheetWin, "dist/nsh-screenshots/shortcuts-sheet-mid-scroll.png");
  await app.keyboard.press("escape").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
  await pause(450);
  await snap(app, "dist/nsh-screenshots/shortcuts-sheet-after-esc.png");

  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  expect(app.shows("shortcuts-sheet")).toBe(true);
  await pause(300);
  await app.press("shortcuts-sheet-close").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
  await pause(350);

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-sheet");
  expect(app.shows("provider-sheet")).toBe(true);
  expect(app.shows("provider-choice-subscription")).toBe(true);
  expect(app.shows("provider-choice-api")).toBe(true);
  expect(app.shows("provider-choice-ollama")).toBe(true);
  await app.press("provider-sheet-close").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("provider-sheet"));
});
