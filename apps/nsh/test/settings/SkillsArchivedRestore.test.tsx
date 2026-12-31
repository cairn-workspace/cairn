import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const ACTIVE_SKILL = {
  id: "deploy-check",
  name: "deploy-check",
  description: "Verify release readiness before shipping.",
  enabled: true,
  source: "local",
};

const ARCHIVED_SKILL = {
  id: "legacy-linter",
  name: "legacy-linter",
  description: "Checks legacy code conventions before commit.",
  archivedAt: 1_760_000_000_000,
};

async function openDesktopSkillsSettings(restoreFail = false) {
  let skills: Record<string, unknown>[] = [{ ...ACTIVE_SKILL }];
  let archived: Record<string, unknown>[] = [{ ...ARCHIVED_SKILL }];
  const restoreCalls: string[] = [];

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
          projects: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
          skills,
        },
      }),
      "GET *api/teams/team-demo/archived-skills*": () => ({
        status: 200,
        body: archived,
      }),
      "DELETE *api/teams/team-demo/skills/*": (req) => {
        const id = req.url.split("/").at(-1) ?? "";
        const gone = skills.find((item) => item.id === id);
        skills = skills.filter((item) => item.id !== id);
        if (gone) archived = [...archived, { ...gone, archivedAt: 1_760_000_000_001 }];
        return { status: 200, body: { id } };
      },
      "POST *api/teams/team-demo/archived-skills/*/restore": (req) => {
        const parts = req.url.split("/");
        const id = parts.at(-2) ?? "";
        restoreCalls.push(id);
        if (restoreFail) return { status: 409, body: { error: "Skill directory already exists" } };
        const found = archived.find((item) => item.id === id);
        if (found) {
          archived = archived.filter((item) => item.id !== id);
          skills = [
            ...skills,
            {
              id: found.id,
              name: found.name,
              description: found.description,
              enabled: true,
              source: "local",
            },
          ];
        }
        return { status: 200, body: { id } };
      },
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-skills");
  await app.press("settings-nav-skills");
  await app.waitFor("settings-skills-section");
  await app.waitFor("skill-row-deploy-check");
  return { app, restoreCalls };
}

test("desktop: Settings -> Skills lists archived skills and restores one into active skills", async () => {
  const { app, restoreCalls } = await openDesktopSkillsSettings();
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

  await app.waitFor("skills-archived-section");
  await app.waitFor("archived-skill-row-legacy-linter");
  await app.waitFor("skill-restore-legacy-linter");
  await app.screenshot(`${captureDir}/01-before-restore.png`).catch(() => undefined);

  await app.press("skill-restore-legacy-linter");
  await app.waitFor("skill-row-legacy-linter");
  await app.waitUntil(() => app.count("archived-skill-row-legacy-linter") === 0);
  await app.waitUntil(() => app.count("skills-archived-section") === 0);
  expect(restoreCalls).toEqual(["legacy-linter"]);
  await app.screenshot(`${captureDir}/02-after-restore.png`).catch(() => undefined);
});

test("desktop: restore failure surfaces server error and keeps skill archived", async () => {
  const { app, restoreCalls } = await openDesktopSkillsSettings(true);
  await app.waitFor("skill-restore-legacy-linter");
  await app.press("skill-restore-legacy-linter");
  await app.waitUntil(() => app.texts().some((line) => line.includes("Skill directory already exists")));
  expect(restoreCalls).toEqual(["legacy-linter"]);
  expect(app.count("archived-skill-row-legacy-linter")).toBe(1);
});

test("desktop: archiving a skill happens at once, and Undo in the notice brings it back", async () => {
  const { app, restoreCalls } = await openDesktopSkillsSettings();
  await app.press("skill-menu-deploy-check");
  await app.chooseMenuItem("归档");
  await app.waitFor("archived-skill-row-deploy-check");
  await app.waitUntil(() => app.count("skill-row-deploy-check") === 0);
  await app.press("skill-archive-undo >> nth=0");
  await app.waitFor("skill-row-deploy-check");
  expect(restoreCalls).toEqual(["deploy-check"]);
});
