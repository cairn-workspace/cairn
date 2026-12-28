import { expect, test } from "nsh/test";
import { setLocale } from "./src/i18n";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const EN_NOTES = [
  "## What's New",
  "### New",
  "- Bilingual changelog generated automatically (#7902)",
  "### Fixed",
  "- Prevent English flash while Chinese notes load (#7902)",
].join("\n");

const ZH_NOTES = [
  "## What's New",
  "### New",
  "- 新增自动生成的双语更新日志（#7902）",
  "### Fixed",
  "- 修复中文环境下打开更新日志时短暂闪现英文说明的问题（#7902）",
].join("\n");

test("zh-CN changelog sheet shows compact loading state and transitions directly to Chinese notes without flashing English", async () => {
  setLocale("zh-CN");
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APP_VERSION]: "0.1.9",
      [STORAGE_KEYS.UPDATED_META]: JSON.stringify({
        version: "0.2.0",
        notes: EN_NOTES,
      }),
    },
    modules: {
      os: { homedir: () => "/nobody" },
      "nsh/updater": {
        shellInfo: () => ({ version: "0.2.0", build: 2, nshVersion: "0.10.0", packages: true }),
        checkForUpdate: async () => null,
        downloadUpdate: async () => {},
        installOnQuit: async () => {},
        installAndRestart: async () => {},
      },
    },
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
            { id: "m2", role: "assistant", content: "已更新到 0.2.0，点击左下角查看更新即可查看中文说明。", createdAt: "2026-12-28T10:00:02.000Z" },
          ],
        },
      },
      "GET *latest.json": {
        status: 200,
        delay: 2500,
        body: {
          version: "0.2.0",
          notes: EN_NOTES,
          notesZh: ZH_NOTES,
        },
      },
    },
  });

  await app.waitFor("updated-notice");
  await sleep(600);
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  await app.waitFor("changelog-sheet-loading");
  const loadingText = app.texts().join(" ");
  expect(loadingText).not.toContain("Bilingual changelog generated automatically");
  await app.screenshot("dist/nsh-screenshots/7902-01-loading-no-english-flash.png").catch(() => undefined);

  await app.waitUntil(() => app.texts().join(" ").includes("新增自动生成的双语更新日志"), { timeout: 6000 });
  expect(app.shows("changelog-sheet-loading")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("Bilingual changelog generated automatically");
  await sleep(1200);
  await app.screenshot("dist/nsh-screenshots/7902-02-chinese-notes-loaded.png").catch(() => undefined);
  await sleep(1200);
});
