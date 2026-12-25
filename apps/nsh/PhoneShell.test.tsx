import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const PHONE_BOOTSTRAP = {
  teamId: "team-phone",
  githubLogin: "octocat",
  user: { id: "u1", name: "Ada Lovelace", displayName: "Ada Lovelace" },
  projects: [
    { id: "p1", name: "网店", icon: "globe", color: null },
    { id: "p2", name: "读书笔记", icon: "folder", color: null },
  ],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [
    { id: "m1", name: "MacBook Pro", kind: "local", online: true, capabilities: { osPlatform: "darwin" } },
  ],
};

function shotPath(name: string): string | null {
  const dir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "";
  return dir ? `${dir}/${name}` : null;
}

test("iOS phone shell mounts shared ConversationPane, drawer, and settings sections without desktop chrome", async () => {
  const app = await open("./App.tsx", {
    platform: "ios",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: PHONE_BOOTSTRAP },
      "GET *api/teams/team-phone/projects*": { status: 200, body: PHONE_BOOTSTRAP.projects },
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
      "GET *api/settings/models*": { status: 200, body: { providers: [] } },
    },
  });

  await app.waitFor("phone-shell-root");
  await app.waitFor("phone-nav-bar");
  await app.waitFor("conversation-pane");
  await app.waitFor("composer-input");
  expect(app.shows("workspace-root")).toBe(false);

  const homeShot = shotPath("ios-phone-home.png");
  if (homeShot) await app.screenshot(homeShot);

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer-menu");
  await app.waitFor("phone-drawer-coordinator-btn");

  const drawerShot = shotPath("ios-phone-drawer.png");
  if (drawerShot) await app.screenshot(drawerShot);

  await app.press("phone-drawer-coordinator-btn");
  await app.waitFor("phone-nav-title");

  await app.press("phone-settings-btn");
  await app.waitFor("phone-settings-modal");
  await app.waitFor("phone-settings-row-general");

  const settingsShot = shotPath("ios-phone-settings.png");
  if (settingsShot) await app.screenshot(settingsShot);

  await app.press("phone-settings-row-models");
  await app.waitFor("phone-settings-models");
  await app.press("phone-settings-back-btn");
  await app.waitFor("phone-settings-row-general");
  await app.press("phone-settings-done-btn");
});
