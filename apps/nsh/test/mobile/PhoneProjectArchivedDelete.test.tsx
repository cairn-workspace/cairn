import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOP = { id: "p1", name: "Shop", icon: "globe", color: null, githubRepo: "acme/shop", repoKind: "github", baseBranch: "main" };
const LEGACY = { id: "p9", name: "Legacy Site", icon: "globe", githubRepo: "acme/legacy", archivedAt: 1_760_000_000_000 };

test("ios: mobile settings exposes Archived projects with Restore and confirmed Delete permanently", async () => {
  const projects: Record<string, unknown>[] = [SHOP];
  let archived: Record<string, unknown>[] = [LEGACY];
  const deleteCalls: string[] = [];

  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects,
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
        },
      }),
      "GET *api/teams/team-demo/projects*": () => ({ status: 200, body: [...projects, ...archived] }),
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *branches*": { status: 200, body: { defaultBranch: "main", branches: [] } },
      "DELETE *api/projects/*": (req) => {
        const id = req.url.split("/").at(-1) ?? "";
        deleteCalls.push(id);
        archived = archived.filter((p) => p.id !== id);
        return { status: 200, body: { deleted: true } };
      },
    },
  });

  await app.waitFor("phone-drawer-btn");
  await app.press("phone-drawer-btn");
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("settings-nav-projects");
  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p1");
  await app.waitFor("project-restore-p9");
  await app.waitFor("project-delete-permanent-p9");

  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.screenshot(`${captureDir}/04-ios-archived-list.png`).catch(() => undefined);

  await app.press("project-delete-permanent-p9");
  await app.waitFor("project-delete-sheet");
  await app.screenshot(`${captureDir}/05-ios-delete-confirm.png`).catch(() => undefined);
  await app.press("project-delete-sheet-confirm");
  await app.waitUntil(() => app.count("project-delete-permanent-p9") === 0);
  expect(deleteCalls).toEqual(["p9"]);
  await app.screenshot(`${captureDir}/06-ios-after-delete.png`).catch(() => undefined);
});
