import { expect, test } from "nsh/test";
import { enUS } from "./src/i18n/en-US";
import { zhCN } from "./src/i18n/zh-CN";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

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

  const app = await open("./App.tsx", {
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

test("remove skill confirmation copy points to in-app archive instead of web client", () => {
  expect(enUS["skills.removeDesc"]).not.toMatch(/web/i);
  expect(enUS["skills.removeDesc"]).toMatch(/archived/i);
  expect(zhCN["skills.removeDesc"]).not.toContain("网页");
  expect(zhCN["skills.removeDesc"]).toContain("已归档");
});
