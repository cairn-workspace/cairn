import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const LOCAL_SERVER = "http://127.0.0.1:8787";
const OWNER_TOKEN = "a".repeat(64);

const BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Ada Lovelace", displayName: "Ada Lovelace" },
  projects: [{ id: "p1", name: "cairn", icon: "folder", color: null }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
};

test("native cloud migration sheet and post-migration summary render cleanly on macOS", async () => {
  const app = await open("./CloudServerMigrationFixture.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        id: "local-embedded",
        name: "Local",
        url: LOCAL_SERVER,
        token: OWNER_TOKEN,
        source: "manual",
      }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/teams/team-demo/projects*": { status: 200, body: BOOTSTRAP.projects },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/remote/routes": { status: 200, body: { environmentId: "env-local-1", routes: [] } },
      "GET *api/remote/devices": { status: 200, body: [] },
      "GET *api/server/lan-hosts": { status: 200, body: { hosts: [] } },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-remote");
  await app.waitFor("cloud-migration-options");

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(400);
  await app.screenshot(`${shotDir}/01-cloud-migration-sheet-light.png`).catch(() => undefined);

  await app.press("pairing-cancel");
  await app.press("settings-nav-remote");
  await app.waitFor("migration-summary-card");
  expect(app.texts().join(" ")).toContain("litestream restore");
  await app.wait(400);
  await app.screenshot(`${shotDir}/02-cloud-migration-summary-light.png`).catch(() => undefined);

});
