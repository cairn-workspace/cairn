import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const SHOP = { id: "p1", name: "Shop", icon: "globe", color: null, githubRepo: "acme/shop", repoKind: "github", baseBranch: "main" };
const LEGACY = { id: "p9", name: "Legacy Site", icon: "globe", githubRepo: "acme/legacy", archivedAt: 1_760_000_000_000 };

async function openProjectsSettings(opts: { platform: "macos" | "ios"; deleteFail?: boolean }) {
  let projects: Record<string, unknown>[] = [SHOP];
  let archived: Record<string, unknown>[] = [LEGACY];
  const deleteCalls: string[] = [];

  const app = await open("./App.tsx", {
    platform: opts.platform,
    width: opts.platform === "ios" ? 390 : 1280,
    height: opts.platform === "ios" ? 844 : 820,
    ...(opts.platform === "ios" ? { colorScheme: "dark" as const } : {}),
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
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
      "POST *api/projects/*/archive": (req) => {
        const id = req.url.split("/").at(-2);
        const target = projects.find((p) => p.id === id);
        if (target) {
          archived = [...archived, { ...target, archivedAt: 1_760_000_100_000 }];
          projects = projects.filter((p) => p.id !== id);
        }
        return { status: 200, body: {} };
      },
      "POST *api/projects/*/unarchive": (req) => {
        const id = req.url.split("/").at(-2);
        const target = archived.find((p) => p.id === id);
        if (target) {
          projects = [...projects, { ...target, archivedAt: null }];
          archived = archived.filter((p) => p.id !== id);
        }
        return { status: 200, body: {} };
      },
      "DELETE *api/projects/*": (req) => {
        const id = req.url.split("/").at(-1) ?? "";
        deleteCalls.push(id);
        if (opts.deleteFail) {
          return { status: 409, body: { error: "Project still has an active worker running" } };
        }
        archived = archived.filter((p) => p.id !== id);
        return { status: 200, body: { deleted: true } };
      },
    },
  });

  if (opts.platform === "macos") {
    await app.waitFor("project-row-p1");
    await app.keyboard.press("mod+,");
    await app.press("settings-nav-projects");
  } else {
    await app.waitFor("phone-drawer-btn");
    await app.press("phone-drawer-btn");
    await app.waitFor("open-settings-btn");
    await app.press("open-settings-btn");
    await app.waitFor("settings-nav-projects");
    await app.press("settings-nav-projects");
  }
  await app.waitFor("settings-project-row-p1");
  return { app, deleteCalls };
}

test("desktop: archived project permanent delete requires confirmation and removes project", async () => {
  const { app, deleteCalls } = await openProjectsSettings({ platform: "macos" });
  const captureDir = process.env.CAIRN_CAPTURE_DIR;
  await app.waitFor("project-restore-p9");
  await app.waitFor("project-delete-permanent-p9");
  if (captureDir) await app.screenshot(`${captureDir}/01-desktop-archived-list.png`);

  await app.press("project-delete-permanent-p9");
  await app.waitFor("project-delete-sheet");
  if (captureDir) await app.screenshot(`${captureDir}/02-desktop-delete-confirm.png`);
  await app.press("project-delete-sheet-cancel");
  await app.waitUntil(() => app.count("project-delete-sheet") === 0);
  expect(deleteCalls.length).toBe(0);
  expect(app.count("project-delete-permanent-p9")).toBe(1);

  await app.press("project-delete-permanent-p9");
  await app.waitFor("project-delete-sheet");
  await app.press("project-delete-sheet-confirm");
  await app.waitUntil(() => app.count("project-delete-permanent-p9") === 0);
  expect(deleteCalls).toEqual(["p9"]);
  if (captureDir) await app.screenshot(`${captureDir}/03-desktop-after-delete.png`);
});

test("desktop: permanent delete surfaces server error and keeps archived project on failure", async () => {
  const { app, deleteCalls } = await openProjectsSettings({ platform: "macos", deleteFail: true });
  await app.waitFor("project-delete-permanent-p9");
  await app.press("project-delete-permanent-p9");
  await app.waitFor("project-delete-sheet");
  await app.press("project-delete-sheet-confirm");
  await app.waitUntil(() => app.texts().some((line) => line.includes("Project still has an active worker running")));
  expect(deleteCalls).toEqual(["p9"]);
  expect(app.count("project-delete-permanent-p9")).toBe(1);
});

test("ios: mobile settings exposes Archived projects with Restore and confirmed Delete permanently", async () => {
  const { app, deleteCalls } = await openProjectsSettings({ platform: "ios" });
  const captureDir = process.env.CAIRN_CAPTURE_DIR;
  await app.waitFor("project-restore-p9");
  await app.waitFor("project-delete-permanent-p9");
  if (captureDir) await app.screenshot(`${captureDir}/04-ios-archived-list.png`);

  await app.press("project-delete-permanent-p9");
  await app.waitFor("project-delete-sheet");
  if (captureDir) await app.screenshot(`${captureDir}/05-ios-delete-confirm.png`);
  await app.press("project-delete-sheet-confirm");
  await app.waitUntil(() => app.count("project-delete-permanent-p9") === 0);
  expect(deleteCalls).toEqual(["p9"]);
  if (captureDir) await app.screenshot(`${captureDir}/06-ios-after-delete.png`);
});
