import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

async function quitModes(storage: Record<string, string>, expected: number): Promise<string[]> {
  const modes: string[] = [];
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      ...storage,
    },
    modules: { "nsh/desktop": { "Application.setQuitMode": (mode: string) => { modes.push(mode); } } },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("sidebar-collapse-btn");
  await app.waitUntil(() => modes.length >= expected);
  return modes;
}

test("closing the window keeps the app in the tray, also where an older version was told to quit", async () => {
  expect(await quitModes({ "cairn.close-behavior.v1": "quit" }, 1)).toEqual(["explicit"]);
});

test("a release check can end the app by closing its window", async () => {
  expect(await quitModes({ [STORAGE_KEYS.RELEASE_CHECK_QUIT_ON_CLOSE]: "1" }, 2)).toEqual(["explicit", "lastWindowClosed"]);
});
