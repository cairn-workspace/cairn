import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ignoreClosedWindow = (err: unknown) => {
  if (!String(err).includes("the window is gone")) throw err;
};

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

test("ShortcutsSheet (Cmd+/) opens crisply and dismisses smoothly on Enter and Escape", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.APPEARANCE]: "light",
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
  await captureStep(app, "01-main-before-shortcuts", { holdMs: 450 });

  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  await captureStep(app, "02-shortcuts-open", { holdMs: 650 });
  expect(app.shows("shortcuts-sheet")).toBe(true);

  const startedAt = Date.now();
  await app.keyboard.press("enter").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
  const enterDismissMs = Date.now() - startedAt;
  expect(enterDismissMs).toBeLessThan(800);
  await captureStep(app, "03-after-enter-dismiss", { holdMs: 550 });

  // Re-open and close with Escape to verify both paths stay responsive
  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  await pause(300);
  await captureStep(app, "04-shortcuts-reopened", { holdMs: 450 });
  await app.keyboard.press("escape").catch(ignoreClosedWindow);
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
  await captureStep(app, "05-after-escape-dismiss", { holdMs: 450 });
});
