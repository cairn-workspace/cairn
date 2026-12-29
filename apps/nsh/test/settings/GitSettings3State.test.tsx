import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const PROJECT_GH = {
  id: "p-gh",
  name: "cairn",
  repoKind: "github",
  githubRepo: "cairn-workspace/cairn",
  baseBranch: "main",
  landingMode: "branch",
  shipInstruction: "Squash merge after CI is green",
};

const WORKTREES = [
  {
    id: "w1",
    machineId: "m1",
    projectId: "p-gh",
    todoId: "t-done",
    branch: "cairn/old-fix",
    path: "/tmp/wt/w1",
    sizeBytes: 1024 * 1024 * 12,
    lastUsedAt: 1_700_000_000_000,
    onlyHere: false,
  },
];

async function toggleSwitch(
  app: { nativeEvent: (s: string, n: string, d?: unknown) => Promise<void>; press: (s: string) => Promise<void> },
  testID: string,
  checked: boolean,
) {
  try {
    await app.press(testID);
  } catch {
    await app.nativeEvent(testID, "change", { checked });
  }
}

async function openGit3StateApp(opts: {
  failGitSettingsOnce?: Record<string, string>;
  failRemoveWorktreeOnce?: boolean;
  failProjectPatchFields?: Record<string, string>;
}) {
  let gitSettings = { branchPrefix: "cairn", autoFixNewPrs: true, autoArchiveMerged: false };
  let project = { ...PROJECT_GH };
  let trees = WORKTREES.map((w) => ({ ...w }));
  const gitPatchCounts: Record<string, number> = {};
  const projectPatchCounts: Record<string, number> = {};
  let removeAttempts = 0;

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
          projects: [project],
          todos: [{ id: "t-done", title: "Old task", projectId: "p-gh", phase: "done", section: "resolved" }],
          prs: [],
          machines: [{ id: "m1", name: "Studio", kind: "local", online: true }],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [],
          gitSettings,
        },
      }),
      "GET *api/conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/usage/daily*": { status: 200, body: { days: [], machines: [] } },
      "GET *api/teams/team-demo/worktrees": () => ({ status: 200, body: { worktrees: trees } }),
      "GET *api/projects/p-gh/branches": {
        status: 200,
        body: { defaultBranch: "main", branches: ["main", "release"] },
      },
      "PATCH *api/teams/team-demo/git-settings": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        const key = Object.keys(body)[0] ?? "unknown";
        gitPatchCounts[key] = (gitPatchCounts[key] ?? 0) + 1;
        const failMsg = opts.failGitSettingsOnce?.[key];
        if (failMsg && gitPatchCounts[key] === 1) return { status: 503, body: { error: failMsg } };
        gitSettings = { ...gitSettings, ...body };
        return { status: 200, body: gitSettings };
      },
      "DELETE *api/teams/team-demo/worktrees*": (req) => {
        removeAttempts += 1;
        if (opts.failRemoveWorktreeOnce && removeAttempts === 1) {
          return { status: 409, body: { error: "Worktree directory is locked by another process" } };
        }
        const id = req.url.split("/").at(-1) ?? "";
        trees = trees.filter((w) => w.id !== id);
        return { status: 200, body: {} };
      },
      "PATCH *api/projects/p-gh": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        const key = Object.keys(body)[0] ?? "unknown";
        projectPatchCounts[key] = (projectPatchCounts[key] ?? 0) + 1;
        const failMsg = opts.failProjectPatchFields?.[key];
        if (failMsg && projectPatchCounts[key] === 1) return { status: 500, body: { error: failMsg } };
        project = { ...project, ...body };
        return { status: 200, body: project };
      },
    },
  });

  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-git");
  await app.waitFor("git-autofix-toggle");

  return { app, counts: () => ({ gitPatchCounts, projectPatchCounts, removeAttempts }) };
}

test("GitSection toggles and branch prefix surface inline errors on failure and recover on retry", async () => {
  const { app, counts } = await openGit3StateApp({
    failGitSettingsOnce: {
      autoFixNewPrs: "AutoFix service unavailable",
      branchPrefix: "Failed to persist branch prefix",
      autoArchiveMerged: "Archive setting write timed out",
    },
  });
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

  await toggleSwitch(app, "git-autofix-toggle", false);
  await app.waitFor("git-autofix-error");
  expect(app.texts().some((line) => line.includes("AutoFix service unavailable"))).toBe(true);

  await app.clear("git-branch-prefix");
  await app.type("git-branch-prefix", "dev");
  await app.keyboard.press("Enter");
  await app.waitFor("git-branch-prefix-error");
  expect(app.texts().some((line) => line.includes("Failed to persist branch prefix"))).toBe(true);

  await toggleSwitch(app, "git-auto-archive", true);
  await app.waitFor("git-auto-archive-error");
  expect(app.texts().some((line) => line.includes("Archive setting write timed out"))).toBe(true);
  await app.screenshot(`${captureDir}/01-git-section-inline-errors.png`).catch(() => undefined);

  await app.press("git-autofix-error-retry");
  await app.waitUntil(() => app.count("git-autofix-error") === 0);
  expect(counts().gitPatchCounts.autoFixNewPrs).toBe(2);

  await app.press("git-branch-prefix-error-retry");
  await app.waitUntil(() => app.count("git-branch-prefix-error") === 0);
  expect(counts().gitPatchCounts.branchPrefix).toBe(2);

  await app.press("git-auto-archive-error-retry");
  await app.waitUntil(() => app.count("git-auto-archive-error") === 0);
  expect(counts().gitPatchCounts.autoArchiveMerged).toBe(2);
});

test("AllWorktrees removal surfaces inline error on failure and removes worktree on retry", async () => {
  const { app, counts } = await openGit3StateApp({ failRemoveWorktreeOnce: true });
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

  await app.waitFor("git-worktrees-open");
  await app.press("git-worktrees-open");
  await app.waitFor("worktree-w1");

  app.onDialog(() => "移除");
  await app.press("git-worktrees-clean");
  await app.waitFor("git-worktrees-remove-error");
  expect(app.shows("worktree-w1")).toBe(true);
  expect(app.texts().some((line) => line.includes("Worktree directory is locked by another process"))).toBe(true);
  await app.screenshot(`${captureDir}/02-worktrees-remove-inline-error.png`).catch(() => undefined);

  await app.press("git-worktrees-remove-error-retry");
  await app.waitUntil(() => app.count("git-worktrees-remove-error") === 0);
  await app.waitUntil(() => !app.shows("worktree-w1"));
  expect(counts().removeAttempts).toBe(2);
});

test("ProjectGitSettings surfaces inline errors for landing mode, repo, and merge instructions and recovers on retry", async () => {
  const { app, counts } = await openGit3StateApp({
    failProjectPatchFields: {
      landingMode: "Project config locked",
      githubRepo: "Repository not accessible",
      shipInstruction: "Merge instructions write failed",
    },
  });
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

  await app.press("git-project-p-gh");
  await app.waitFor("project-settings-detail-p-gh");

  await app.press("git-landing-mode-p-gh");
  await app.chooseMenuItem("目标分支");
  await app.waitFor("git-settings-error-p-gh");
  expect(app.texts().some((line) => line.includes("Project config locked"))).toBe(true);
  await app.press("git-settings-error-p-gh-retry");
  await app.waitUntil(() => app.count("git-settings-error-p-gh") === 0);
  expect(counts().projectPatchCounts.landingMode).toBe(2);

  await app.press("git-edit-repo-p-gh");
  await app.clear("git-repo-input-p-gh");
  await app.type("git-repo-input-p-gh", "acme/cairn-next");
  await app.press("git-repo-save-p-gh");
  await app.waitFor("git-repo-error-p-gh");
  expect(app.texts().some((line) => line.includes("Repository not accessible"))).toBe(true);
  await app.press("git-repo-error-p-gh-retry");
  await app.waitUntil(() => app.count("git-repo-error-p-gh") === 0);
  expect(counts().projectPatchCounts.githubRepo).toBe(2);

  await app.press("git-edit-ship-p-gh");
  await app.clear("git-ship-input-p-gh");
  await app.type("git-ship-input-p-gh", "Rebase before merge");
  await app.press("git-ship-save-p-gh");
  await app.waitFor("git-ship-error-p-gh");
  expect(app.texts().some((line) => line.includes("Merge instructions write failed"))).toBe(true);
  await app.screenshot(`${captureDir}/03-project-git-inline-error.png`).catch(() => undefined);
  await app.press("git-ship-error-p-gh-retry");
  await app.waitUntil(() => app.count("git-ship-error-p-gh") === 0);
  expect(counts().projectPatchCounts.shipInstruction).toBe(2);
});
