import { expect, test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const EN_NOTES = [
  "# Cairn Stable 0.1.9410",
  "### New",
  "- Bilingual changelog generated automatically (#7902)",
  "### Fixed",
  "- Prevent English flash while Chinese notes load (#7902)",
].join("\n");

const ZH_NOTES = [
  "# Cairn Stable 0.1.9410",
  "### New",
  "- 新增自动生成的双语更新日志（#7902）",
  "### Fixed",
  "- 修复中文环境下打开更新日志时短暂闪现英文说明的问题（#7902）",
].join("\n");

test("zh-CN ChangelogWindow shows loading state while notesZh hydrates and transitions directly to Chinese notes without flashing English", async () => {
  setLocale("zh-CN");
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", path: "/tmp/cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m1", role: "user", content: "检查一下这次更新的中文更新日志。", createdAt: "2026-12-28T10:00:00.000Z" },
            { id: "m2", role: "assistant", content: "点击左下角菜单中的更新日志即可查看中文说明。", createdAt: "2026-12-28T10:00:02.000Z" },
          ],
        },
      },
      "GET *api.github.com/repos/cairn-workspace/cairn/releases*": {
        status: 200,
        body: [
          {
            tag_name: "nsh-stable",
            name: "Cairn Native stable (0.1.9410)",
            prerelease: true,
            draft: false,
            published_at: "2026-12-28T10:00:00Z",
            body: EN_NOTES,
            html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable",
          },
        ],
      },
      "GET *latest.json": {
        status: 200,
        delay: 1800,
        body: {
          version: "0.1.9410",
          notes: EN_NOTES,
          notesZh: ZH_NOTES,
        },
      },
    },
  });

  await app.waitFor("open-settings-btn");
  await sleep(600);
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-changelog");
  await sleep(400);
  await app.press("account-menu-changelog");
  await app.waitFor("changelog-window");
  await app.waitFor("changelog-window-loading");
  const loadingText = app.texts().join(" ");
  expect(loadingText).not.toContain("Bilingual changelog generated automatically");
  await app.screenshot("dist/nsh-screenshots/7902-01-changelog-loading.png").catch(() => undefined);

  await app.waitUntil(() => app.texts().join(" ").includes("新增自动生成的双语更新日志"), { timeout: 6000 });
  expect(app.shows("changelog-window-loading")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("Bilingual changelog generated automatically");
  await sleep(1200);
  await app.screenshot("dist/nsh-screenshots/7902-02-changelog-zh-loaded.png").catch(() => undefined);
  await sleep(1200);
});
