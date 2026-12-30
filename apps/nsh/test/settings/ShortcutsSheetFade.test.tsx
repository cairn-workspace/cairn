import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ignoreClosedWindow = (err: unknown) => {
  if (!String(err).includes("the window is gone")) throw err;
};

async function snap(target: { screenshot: (path: string) => Promise<unknown> }, path: string) {
  try {
    await target.screenshot(path);
  } catch (err) {
    if (!String(err).includes("needs a real platform") && !String(err).includes("No such file or directory")) throw err;
  }
}

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
  todos: [],
  machines: [{ id: "mini", name: "Studio Mac mini", kind: "local", online: true }],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
  skills: [],
};

test("ShortcutsSheet scrolls cleanly from top state to mid-scroll state with ListUnderActions fadeEdges", async () => {
  const app = await open("../../App.tsx", {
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
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/teams/team-demo/providers": { status: 200, body: [] },
      "GET *api/teams/team-demo/model-routes": { status: 200, body: {} },
      "GET *api/teams/team-demo/models*": { status: 200, body: { models: [] } },
      "GET *accounts*": { status: 200, body: { accounts: {} } },
    },
  });

  await app.waitFor("sidebar-collapse-btn");
  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  await app.waitFor("shortcuts-sheet-list");
  await pause(400);

  const sheetWin = app.windowIds().includes("shortcuts-sheet") ? app.window("shortcuts-sheet") : app;
  const topHeadingBefore = app.layout("text:导航与搜索");
  expect(topHeadingBefore).not.toBeNull();
  await snap(sheetWin, "dist/nsh-screenshots/01-shortcuts-sheet-top.png");

  await app.scroll("shortcuts-sheet-list", 180);
  await pause(400);
  const topHeadingAfter = app.layout("text:导航与搜索");
  expect(topHeadingAfter).not.toBeNull();
  expect((topHeadingAfter?.y ?? 0) < (topHeadingBefore?.y ?? 0) - 100).toBe(true);
  await snap(sheetWin, "dist/nsh-screenshots/02-shortcuts-sheet-mid-scroll.png");

  await app.scroll("shortcuts-sheet-list", 1200);
  await pause(400);
  const topHeadingBottom = app.layout("text:导航与搜索");
  expect(topHeadingBottom).not.toBeNull();
  expect((topHeadingBottom?.y ?? 0) < (topHeadingAfter?.y ?? 0) - 50).toBe(true);
  await snap(sheetWin, "dist/nsh-screenshots/03-shortcuts-sheet-bottom.png");

  await app.press("shortcuts-sheet-close").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
});
