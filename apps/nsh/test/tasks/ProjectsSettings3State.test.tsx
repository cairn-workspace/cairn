import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOP = {
  id: "p1",
  name: "Shop",
  icon: "globe",
  color: null,
  description: "Initial goal",
  githubRepo: "acme/shop",
  repoKind: "github",
  baseBranch: "main",
};
const LEGACY = {
  id: "p9",
  name: "Legacy Site",
  icon: "globe",
  githubRepo: "acme/legacy",
  archivedAt: 1_760_000_000_000,
};

async function openProjects3StateApp(opts: {
  failDeleteOnce?: boolean;
  failRestoreOnce?: boolean;
  failPatchOnce?: boolean;
  failArchiveOnce?: boolean;
}) {
  let projects: Record<string, unknown>[] = [{ ...SHOP }];
  let archived: Record<string, unknown>[] = [{ ...LEGACY }];
  let deleteAttempts = 0;
  let restoreAttempts = 0;
  let patchAttempts = 0;
  let archiveAttempts = 0;

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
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
      "DELETE *api/projects/*": (req) => {
        deleteAttempts += 1;
        if (opts.failDeleteOnce && deleteAttempts === 1) {
          return { status: 409, body: { error: "Project still has an active worker running" } };
        }
        const id = req.url.split("/").at(-1) ?? "";
        archived = archived.filter((p) => p.id !== id);
        return { status: 200, body: { deleted: true } };
      },
      "POST *api/projects/*/unarchive": (req) => {
        restoreAttempts += 1;
        if (opts.failRestoreOnce && restoreAttempts === 1) {
          return { status: 503, body: { error: "Restore service temporarily unavailable" } };
        }
        const id = req.url.split("/").at(-2) ?? "";
        const found = archived.find((p) => p.id === id);
        if (found) {
          archived = archived.filter((p) => p.id !== id);
          projects = [...projects, { ...found, archivedAt: null }];
        }
        return { status: 200, body: { ok: true } };
      },
      "POST *api/projects/*/archive": (req) => {
        archiveAttempts += 1;
        if (opts.failArchiveOnce && archiveAttempts === 1) {
          return { status: 409, body: { error: "Active task blocks archive" } };
        }
        const id = req.url.split("/").at(-2) ?? "";
        const found = projects.find((p) => p.id === id);
        if (found) {
          projects = projects.filter((p) => p.id !== id);
          archived = [{ ...found, archivedAt: Date.now() }, ...archived];
        }
        return { status: 200, body: { ok: true } };
      },
      "PATCH *api/projects/*": (req) => {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const id = req.url.split("/").at(-1) ?? "";
        patchAttempts += 1;
        if (opts.failPatchOnce && patchAttempts === 1) {
          return { status: 500, body: { error: "Database busy" } };
        }
        projects = projects.map((p) => (p.id === id ? { ...p, ...body } : p));
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p1");
  return {
    app,
    counts: () => ({ deleteAttempts, restoreAttempts, patchAttempts, archiveAttempts }),
  };
}

test("permanent delete keeps sheet open with inline error on failure and succeeds on retry", async () => {
  const { app, counts } = await openProjects3StateApp({ failDeleteOnce: true });
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.waitFor("project-delete-permanent-p9");
  await app.press("project-delete-permanent-p9");
  await app.waitFor("project-delete-sheet");
  await app.press("project-delete-sheet-confirm");

  await app.waitFor("project-delete-error");
  expect(app.count("project-delete-sheet")).toBe(1);
  expect(app.texts().some((line) => line.includes("Project still has an active worker running"))).toBe(true);
  await app.screenshot(`${captureDir}/01-delete-inline-error.png`).catch(() => undefined);

  await app.press("project-delete-error-retry");
  await app.waitUntil(() => app.count("project-delete-sheet") === 0);
  await app.waitUntil(() => app.count("project-delete-permanent-p9") === 0);
  expect(counts().deleteAttempts).toBe(2);
});

test("archived project restore shows inline error on failure and recovers on retry", async () => {
  const { app, counts } = await openProjects3StateApp({ failRestoreOnce: true });
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.waitFor("project-restore-p9");
  await app.press("project-restore-p9");

  await app.waitFor("project-restore-error");
  expect(app.texts().some((line) => line.includes("Restore service temporarily unavailable"))).toBe(true);
  await app.screenshot(`${captureDir}/02-restore-inline-error.png`).catch(() => undefined);

  await app.press("project-restore-error-retry");
  await app.waitUntil(() => app.count("project-restore-error") === 0);
  await app.waitUntil(() => app.count("project-restore-p9") === 0);
  expect(counts().restoreAttempts).toBe(2);
});

test("project details save and archive surface inline errors on failure and recover on retry", async () => {
  const { app, counts } = await openProjects3StateApp({ failPatchOnce: true, failArchiveOnce: true });
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.press("settings-project-row-p1");
  await app.waitFor("project-settings-detail-p1");

  await app.type("project-description", "Updated checkout goal");
  await app.waitFor("project-description-save");
  await app.press("project-description-save");
  await app.waitFor("project-description-error");
  expect(app.texts().some((line) => line.includes("Database busy"))).toBe(true);

  await app.press("project-archive");
  await app.waitFor("project-archive-error");
  expect(app.texts().some((line) => line.includes("Active task blocks archive"))).toBe(true);
  await app.screenshot(`${captureDir}/03-project-details-inline-errors.png`).catch(() => undefined);

  await app.press("project-description-error-retry");
  await app.waitUntil(() => app.count("project-description-error") === 0);
  expect(counts().patchAttempts).toBe(2);

  await app.press("project-archive-error-retry");
  await app.waitUntil(() => app.count("project-settings-detail-p1") === 0);
  expect(counts().archiveAttempts).toBe(2);
});
