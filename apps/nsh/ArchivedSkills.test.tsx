import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const SKILL = { id: "old-notes", name: "old-notes", description: "整理会议记录", archivedAt: 1 };

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

async function skillsPage(network: Network) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines: [], skills: [] },
      },
      ...network,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-skills");
  await app.waitFor("settings-skills-section");
  return app;
}

test("a skill archived for not being used is brought back from the skills page", async () => {
  let archived = [SKILL];
  let restored = 0;
  const app = await skillsPage({
    "GET *api/teams/team-demo/archived-skills": () => ({ status: 200, body: archived }),
    "POST *api/teams/team-demo/archived-skills/old-notes/restore": () => {
      restored += 1;
      archived = [];
      return { status: 200, body: { id: SKILL.id } };
    },
  });
  await app.waitFor("archived-skills");
  expect(app.texts().join("\n")).toContain("整理会议记录");
  await app.press("skill-restore-old-notes");
  expect(restored).toBe(1);
  expect(app.shows("archived-skills")).toBe(false);
  expect(app.texts().join("\n")).toContain("已恢复「old-notes」");
});

test("a skill whose name is taken stays archived and says why", async () => {
  const app = await skillsPage({
    "GET *api/teams/team-demo/archived-skills": { status: 200, body: [SKILL] },
    "POST *api/teams/team-demo/archived-skills/old-notes/restore": { status: 409, body: { error: "a skill named old-notes already exists" } },
  });
  await app.waitFor("archived-skills");
  await app.press("skill-restore-old-notes");
  expect(app.shows("skill-restore-old-notes")).toBe(true);
  expect(app.texts().join("\n")).toContain("恢复失败");
});

test("with nothing archived the page has no archive", async () => {
  const app = await skillsPage({ "GET *api/teams/team-demo/archived-skills": { status: 200, body: [] } });
  expect(app.shows("archived-skills")).toBe(false);
  expect(app.texts().join("\n")).toContain("还没有安装技能");
});
