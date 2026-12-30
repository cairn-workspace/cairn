import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ignoreClosedWindow = (err: unknown) => {
  if (!String(err).includes("the window is gone")) throw err;
};

async function snap(app: Awaited<ReturnType<typeof open>>, path: string) {
  try {
    await app.screenshot(path);
  } catch (err) {
    const msg = String(err);
    if (!msg.includes("needs a real platform") && !msg.includes("No such file or directory")) throw err;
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
      capabilities: { accounts: {} },
    },
  ],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
  skills: [],
};

test("AppSheet closes cleanly on Escape via JS keymap without flash", async () => {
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

  await app.waitFor("open-settings-btn");
  await pause(800);
  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  expect(app.shows("shortcuts-sheet")).toBe(true);
  await pause(600);
  await snap(app, "dist/nsh-screenshots/shortcuts-sheet-open.png");

  await app.keyboard.press("escape").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
  await pause(700);
  await snap(app, "dist/nsh-screenshots/shortcuts-sheet-after-esc.png");

  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  await pause(600);
  await app.press("shortcuts-sheet-close").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
  await pause(600);
});
