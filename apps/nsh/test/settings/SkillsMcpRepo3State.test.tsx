import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

async function openSettingsSection(app: Awaited<ReturnType<typeof open>>, section: string) {
  await app.waitFor("text:Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  if (!app.shows(`settings-nav-${section}`)) await app.press("settings-nav-advanced");
  await app.press(`settings-nav-${section}`);
}

const BASE_USER = { id: "u1", name: "Alex Chen", email: "alex@example.com" };

test("ImportSkillSheet and ArchivedSkillRow show inline errors with zero layout shift, dismiss, and recover", async () => {
  let importAttempts = 0;
  let restoreAttempts = 0;
  let archivedList = [{ id: "sk-arch-1", name: "deploy-helper", description: "Archived deploy skill" }];
  const app = await open("../../App.tsx", {
    platform: "macos", colorScheme: "light", width: 1280, height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo", user: BASE_USER,
          projects: [{ id: "p1", name: "cairn", group: "Projects" }],
          todos: [], machines: [{ id: "m1", name: "studio-mini", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }], skills: [],
        },
      }),
      "GET *api/teams/team-demo/archived-skills": () => ({ status: 200, body: archivedList }),
      "POST *api/teams/team-demo/skills/import": () => {
        importAttempts += 1;
        return importAttempts === 1
          ? { status: 422, delay: 300, body: { error: "Repository has no SKILL.md" } }
          : { status: 200, body: { id: "sk-new-1", name: "imported" } };
      },
      "POST *api/teams/team-demo/archived-skills/sk-arch-1/restore": () => {
        restoreAttempts += 1;
        if (restoreAttempts === 1) return { status: 500, delay: 300, body: { error: "Restore locked by runner" } };
        archivedList = [];
        return { status: 200, body: { ok: true } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await openSettingsSection(app, "skills");
  await app.waitFor("skill-restore-sk-arch-1");
  await app.wait(80);

  const idleRestoreBtn = app.layout("skill-restore-sk-arch-1")!;
  await app.press("skill-restore-sk-arch-1");
  await expect(app.press("skill-restore-sk-arch-1")).rejects.toThrow(/disabled/);
  await app.waitUntil(() => restoreAttempts === 1);
  await app.wait(40);
  expect(restoreAttempts).toBe(1);
  expect(Math.abs(app.layout("skill-restore-sk-arch-1")!.width - idleRestoreBtn.width)).toBeLessThanOrEqual(1);

  await app.waitFor("skills-restore-error");
  expect(app.texts().some((line) => line.includes("Restore locked by runner"))).toBe(true);
  await app.press("skills-restore-error-dismiss");
  await app.waitUntil(() => !app.shows("skills-restore-error"));

  await app.press("skill-restore-sk-arch-1");
  await app.waitUntil(() => restoreAttempts === 2);
  await app.waitUntil(() => !app.shows("archived-skill-row-sk-arch-1"));

  await app.press("skill-import");
  await app.waitFor("skill-sheet");
  await app.type("skill-source", "https://github.com/example/missing-skill");
  await app.wait(60);

  const idleImportConfirm = app.layout("skill-sheet-confirm")!;
  await app.press("skill-sheet-confirm");
  await expect(app.press("skill-sheet-confirm")).rejects.toThrow(/disabled/);
  await app.waitUntil(() => importAttempts === 1);
  await app.wait(40);
  expect(importAttempts).toBe(1);
  expect(Math.abs(app.layout("skill-sheet-confirm")!.width - idleImportConfirm.width)).toBeLessThanOrEqual(1);

  await app.waitFor("skill-sheet-error");
  expect(app.shows("skill-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Repository has no SKILL.md"))).toBe(true);
  expect(Math.abs(app.layout("skill-sheet-confirm")!.y - idleImportConfirm.y)).toBeLessThanOrEqual(1);
  await app.screenshot("dist/nsh-screenshots/01-import-skill-inline-error.png").catch(() => undefined);

  await app.press("skill-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("skill-sheet-error"));
  await app.press("skill-sheet-confirm");
  await app.waitUntil(() => importAttempts === 2);
  await app.waitUntil(() => !app.shows("skill-sheet"));
});

test("LocalMcpSheet shows inline error on server failure with zero layout shift, dismisses, and recovers", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos", colorScheme: "light", width: 1280, height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo", user: BASE_USER,
          projects: [{ id: "p1", name: "cairn", group: "Projects" }],
          todos: [], machines: [{ id: "m1", name: "studio-mini", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }], skills: [],
        },
      },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
      "POST *api/teams/team-demo/mcp-connectors": () => {
        attempts += 1;
        return attempts === 1
          ? { status: 500, delay: 300, body: { error: "Binary not found on PATH" } }
          : { status: 200, body: { id: "conn-1" } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await openSettingsSection(app, "machines");
  await app.waitFor("local-mcp-setup-mobile-mcp");
  await app.press("local-mcp-setup-mobile-mcp");
  await app.waitFor("local-mcp-sheet");
  await app.wait(80);

  const idleConfirm = app.layout("local-mcp-sheet-confirm")!;
  await app.press("local-mcp-sheet-confirm");
  await expect(app.press("local-mcp-sheet-confirm")).rejects.toThrow(/disabled/);
  await app.waitUntil(() => attempts === 1);
  await app.wait(40);
  expect(attempts).toBe(1);
  expect(Math.abs(app.layout("local-mcp-sheet-confirm")!.width - idleConfirm.width)).toBeLessThanOrEqual(1);

  await app.waitFor("local-mcp-sheet-error");
  expect(app.shows("local-mcp-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Binary not found on PATH"))).toBe(true);
  expect(Math.abs(app.layout("local-mcp-sheet-confirm")!.y - idleConfirm.y)).toBeLessThanOrEqual(1);
  await app.screenshot("dist/nsh-screenshots/02-local-mcp-inline-error.png").catch(() => undefined);

  await app.press("local-mcp-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("local-mcp-sheet-error"));
  await app.press("local-mcp-sheet-confirm");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("local-mcp-sheet"));
});

test("AddRepositorySheet shows inline error on server failure with zero layout shift, dismisses, and recovers", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos", colorScheme: "light", width: 1280, height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo", user: BASE_USER,
          projects: [{ id: "p1", name: "shop", repoKind: "github", githubRepo: "example/web", baseBranch: "main", repositories: [{ repoKind: "github", githubRepo: "example/web", baseBranch: "main" }] }],
          todos: [], machines: [{ id: "m1", name: "studio-mini", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }], skills: [],
        },
      },
      "PATCH *api/projects/p1": () => {
        attempts += 1;
        return attempts === 1
          ? { status: 409, delay: 300, body: { error: "Repository access denied" } }
          : { status: 200, body: {} };
      },
      "GET *api/projects/p1/branches": { status: 200, body: { defaultBranch: "main", branches: ["main"] } },
      "GET *memories*": { status: 200, body: { memories: [] } },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await openSettingsSection(app, "projects");
  await app.press("settings-project-row-p1");
  await app.waitFor("project-settings-detail-p1");
  await app.waitFor("project-repo-add");
  await app.press("project-repo-add");
  await app.waitFor("add-repo-sheet");
  await app.type("add-repo-target", "example/api");
  await app.wait(60);

  const idleConfirm = app.layout("add-repo-sheet-confirm")!;
  await app.press("add-repo-sheet-confirm");
  await expect(app.press("add-repo-sheet-confirm")).rejects.toThrow(/disabled/);
  await app.waitUntil(() => attempts === 1);
  await app.wait(40);
  expect(attempts).toBe(1);
  expect(Math.abs(app.layout("add-repo-sheet-confirm")!.width - idleConfirm.width)).toBeLessThanOrEqual(1);

  await app.waitFor("add-repo-sheet-error");
  expect(app.shows("add-repo-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Repository access denied"))).toBe(true);
  expect(Math.abs(app.layout("add-repo-sheet-confirm")!.y - idleConfirm.y)).toBeLessThanOrEqual(1);
  await app.screenshot("dist/nsh-screenshots/03-add-repo-inline-error.png").catch(() => undefined);

  await app.press("add-repo-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("add-repo-sheet-error"));
  await app.press("add-repo-sheet-confirm");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("add-repo-sheet"));
});
