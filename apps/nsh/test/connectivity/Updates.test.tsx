import { expect, open, test } from "nsh/test";
import { getLocale, setLocale } from "../../src/i18n";
import {
  appUpdateSettingsSummary,
  appUpdateTooltip,
  createAppUpdateController,
  formatUpdatePercent,
  type AppUpdateState,
} from "../../src/lib/app-update";
import { open as openApp } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const launch = (storage: Record<string, string> = {}, network?: Record<string, { status: number; body: unknown }>) =>
  open("../updated-notice-entry.tsx", { platform: "macos", storage, ...(network ? { network } : {}) });

test("the first launch of a new version says so until it is closed", async () => {
  const app = await launch({ [STORAGE_KEYS.APP_VERSION]: "0.1.9" });
  await app.waitFor("updated-notice");
  expect(app.shows("已更新到 0.2.0")).toBe(true);
  await app.press("updated-notice-close");
  await app.waitUntil(() => !app.shows("updated-notice"));
  expect(app.storage()[STORAGE_KEYS.APP_VERSION]).toBe("0.2.0");
});

test("opening release notes shows the in-app changelog sheet with persisted notes and channel link", async () => {
  const app = await launch({
    [STORAGE_KEYS.APP_VERSION]: "0.1.9",
    [STORAGE_KEYS.UPDATED_META]: JSON.stringify({
      version: "0.2.0",
      notes: "- 修复下载进度环闪烁\n- 优化冷启动秒开",
    }),
  });
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  const joined = app.texts().join(" ");
  expect(joined).toContain("修复下载进度环闪烁");
  expect(joined).toContain("优化冷启动秒开");
  await app.press("changelog-open-github");
  expect(app.openedUrls()).toEqual(["https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable"]);
  await app.press("changelog-sheet-confirm");
  await app.waitUntil(() => !app.shows("changelog-sheet") && !app.shows("updated-notice"));
});

test("missing release notes fall back cleanly in the changelog sheet", async () => {
  const app = await launch({ [STORAGE_KEYS.APP_VERSION]: "0.1.9" });
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  expect(app.texts().join(" ")).toContain("本次更新未附带详细说明");
  await app.press("changelog-sheet-confirm");
  await app.waitUntil(() => !app.shows("updated-notice"));
});

test("missing local release notes fetch structured notes from latest.json", async () => {
  const app = await launch(
    { [STORAGE_KEYS.APP_VERSION]: "0.1.9" },
    {
      "GET *latest.json": {
        status: 200,
        body: {
          version: "0.2.0",
          notes: "## 中文说明\n\n### 修复\n- 补拉在线更新说明",
        },
      },
    },
  );
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  await app.waitUntil(() => app.texts().join(" ").includes("补拉在线更新说明"), { timeout: 5000 });
  expect(app.storage()[STORAGE_KEYS.UPDATED_META]).toContain("补拉在线更新说明");
});

test("placeholder latest.json notes fall back to GitHub Release body", async () => {
  const app = await launch(
    { [STORAGE_KEYS.APP_VERSION]: "0.1.9" },
    {
      "GET *latest.json": {
        status: 200,
        body: {
          version: "0.2.0",
          notes: "Cairn Stable (正式版) 0.2.0: 0 user-facing update(s), 0 internal change(s).\n",
        },
      },
      "GET *api.github.com/repos/*/releases/tags/*": {
        status: 200,
        body: {
          body: "## 中文说明\n\n### 修复\n- 回退读取 GitHub Release 说明",
        },
      },
    },
  );
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  await app.waitUntil(() => app.texts().join(" ").includes("回退读取 GitHub Release 说明"), { timeout: 5000 });
});

test("a first install and a second launch say nothing about an update", async () => {
  const launches: Record<string, string>[] = [{}, { [STORAGE_KEYS.APP_VERSION]: "0.2.0" }];
  for (const storage of launches) {
    const app = await launch(storage);
    await app.waitUntil(() => app.storage()[STORAGE_KEYS.APP_VERSION] === "0.2.0");
    expect(app.shows("updated-notice")).toBe(false);
  }
});

test("checking for updates by hand always answers", async () => {
  const app = await openApp("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines: [], chiefThreads: [{ id: "coord-1", title: "Coordinator" }] },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("sidebar");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("check-update-btn");
  expect(app.texts().join(" ")).toContain("Stable");
  await app.press("check-update-btn");
  await app.waitFor("settings-update-action");
  await app.press("settings-update-action");
  await app.waitUntil(() => app.texts().join(" ").includes("已是最新版本"));
});

function generationBridgeMocks(overrides: Record<string, unknown> = {}) {
  return {
    "VersionUpdater.currentInstallRoot": () => "/tmp/cairn-test-install",
    "VersionUpdater.stageAndActivate": async (_root: string, version: string) => ({
      generation: `${version}-gen`,
      root: "/tmp/cairn-test-install",
      outer: "/tmp/cairn-test-install/Cairn.exe",
      inner: `/tmp/cairn-test-install/versions/${version}-gen/Cairn.exe`,
    }),
    "VersionUpdater.launchStaged": async () => {},
    "VersionUpdater.scheduleQuitHandoff": async () => {},
    "VersionUpdater.markBootHealthy": async () => false,
    "VersionUpdater.lastUpdateResultJson": () => "",
    "VersionUpdater.shouldBackOff": () => false,
    "VersionUpdater.verifyDownloadedArchive": async () => "/tmp/updates/delta-test.tar",
    ...overrides,
  };
}

for (const platform of ["macos", "windows"] as const) {
  test(`a published version is fetched and staged without touching the running app (${platform})`, async () => {
    const calls = { downloads: 0, stages: 0 };
    const app = await open("../../App.tsx", {
      platform,
      width: 1280,
      height: 820,
      clock: {},
      storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }) },
      modules: {
        os: { homedir: () => "/nobody" },
        "cairn/native": generationBridgeMocks({
          "VersionUpdater.stageAndActivate": async (_root: string, version: string) => {
            calls.stages += 1;
            return {
              generation: `${version}-gen`,
              root: "/tmp/cairn-test-install",
              outer: "/tmp/cairn-test-install/Cairn.exe",
              inner: `/tmp/cairn-test-install/versions/${version}-gen/Cairn.exe`,
            };
          },
        }),
        "nsh/updater": {
          checkForUpdate: async () => ({ version: "9.9.9", canInstall: true }),
          downloadUpdate: async () => {
            calls.downloads += 1;
          },
        },
      },
      network: {
        "GET *api/bootstrap": {
          status: 200,
          body: { teamId: "t", user: { id: "u", name: "Alex" }, projects: [], todos: [], machines: [], chiefThreads: [], coordinatorChief: { threadId: "c" } },
        },
        "GET *api/conversations/*": { status: 200, body: { messages: [] } },
        "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      },
    });
    await app.wait(5500);
    await app.waitUntil(() => app.shows("sidebar-update-btn"), { timeout: 12_000 });
    expect(calls.downloads).toBe(1);
    if (platform === "windows") expect(calls.stages).toBe(1);
  });
}

const UPDATE_NETWORK = {
  "GET *api/bootstrap": {
    status: 200,
    body: {
      teamId: "t",
      user: { id: "u", name: "Alex" },
      projects: [],
      todos: [],
      machines: [],
      chiefThreads: [],
      coordinatorChief: { threadId: "c" },
    },
  },
  "GET *api/conversations/*": { status: 200, body: { messages: [] } },
  "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
};

test("downloading, ready, and installing update states stay visible in sidebar and settings", async () => {
  let markDownloadStarted!: () => void;
  let releaseDownload!: () => void;
  const downloadStarted = new Promise<void>((resolve) => {
    markDownloadStarted = resolve;
  });
  const downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  let markInstallStarted!: () => void;
  let releaseInstall!: () => void;
  const installStarted = new Promise<void>((resolve) => {
    markInstallStarted = resolve;
  });
  const installGate = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  let restarted = 0;
  let quitCalls = 0;

  const app = await openApp("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: {
      os: { homedir: () => "/nobody" },
      "nsh/desktop": { "Application.quit": () => { quitCalls += 1; } },
      "cairn/native": generationBridgeMocks({
        "VersionUpdater.launchStaged": async () => {
          restarted += 1;
          markInstallStarted();
          await installGate;
        },
      }),
      "nsh/updater": {
        checkForUpdate: async () => ({ version: "9.9.9", canInstall: true }),
        downloadUpdate: async () => {
          markDownloadStarted();
          await downloadGate;
        },
      },
    },
    network: UPDATE_NETWORK,
  });

  try {
    await app.waitFor("sidebar");
    await app.keyboard.press("mod+,");
    await app.waitFor("settings-nav-machines");
    await app.press("settings-nav-machines");
    await app.waitFor("check-update-btn");
    expect(app.texts().join(" ")).toContain("Stable");
    await app.press("check-update-btn");
    await app.waitFor("settings-update-action");
    await app.press("settings-update-action");

    await downloadStarted;
    await app.waitFor("sidebar-update-downloading");
    expect(app.shows("sidebar-update-downloading")).toBe(true);
    expect(app.texts().join(" ")).toContain("下载中");
    releaseDownload();

    await app.waitFor("sidebar-update-btn");
    expect(app.texts().join(" ")).toContain("新版本 9.9.9");
    expect(app.texts().join(" ")).toContain("重启并更新");

    await app.press("sidebar-update-btn");
    await installStarted;
    await app.waitFor("sidebar-update-installing");
    expect(app.shows("sidebar-update-installing")).toBe(true);
    expect(app.texts().join(" ")).toContain("更新中…");
    releaseInstall();

    await app.waitUntil(() => quitCalls === 1, { timeout: 3000 });
    expect(restarted).toBe(1);
    expect(quitCalls).toBe(1);
  } finally {
    releaseDownload();
    releaseInstall();
  }
});

test("failed update surfaces retry control in sidebar and settings and recovers on retry", async () => {
  let attempt = 0;
  let restarted = 0;
  let quitCalls = 0;

  const app = await openApp("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: {
      os: { homedir: () => "/nobody" },
      "nsh/desktop": { "Application.quit": () => { quitCalls += 1; } },
      "cairn/native": generationBridgeMocks({
        "VersionUpdater.launchStaged": async () => {
          restarted += 1;
        },
      }),
      "nsh/updater": {
        checkForUpdate: async () => ({ version: "9.9.9", canInstall: true }),
        downloadUpdate: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error("network timeout");
        },
      },
    },
    network: UPDATE_NETWORK,
  });

  await app.waitFor("sidebar");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("check-update-btn");
  expect(app.texts().join(" ")).toContain("Stable");
  await app.press("check-update-btn");
  await app.waitFor("settings-update-action");
  await app.press("settings-update-action");

  await app.waitFor("sidebar-update-retry-btn");
  expect(app.texts().join(" ")).toContain("更新失败：network timeout");
  expect(app.texts().join(" ")).toContain("重试");

  await app.press("sidebar-update-retry-btn");
  await app.waitFor("sidebar-update-btn");
  expect(attempt).toBe(2);

  await app.press("check-update-btn");
  await app.waitFor("settings-update-action");
  await app.press("settings-update-action");
  await app.waitUntil(() => restarted === 1);
  expect(restarted).toBe(1);
  await app.waitUntil(() => quitCalls === 1, { timeout: 3000 });
  expect(quitCalls).toBe(1);
});

test("update controller and presenters track clamped download percentages and all phases", async () => {
  const seen: AppUpdateState[] = [];
  const controller = createAppUpdateController(
    {
      check: async () => ({ version: "0.1.9274", canInstall: true }),
      download: async (onProgress) => {
        onProgress({ received: 0, total: 100 });
        onProgress({ received: 64, total: 100 });
        onProgress({ received: 120, total: 100 });
      },
      prepareGeneration: async (version: string) => ({ generation: `gen-${version}` }),
      launchStaged: async () => {},
      quitApp: () => {},
    },
    (next) => seen.push(next),
  );

  await controller.check();
  const downloading = seen.filter((s) => s.phase === "downloading");
  expect(downloading.map((s) => formatUpdatePercent(s.progress))).toEqual([null, "0%", "64%", "100%"]);
  const mid = downloading[2]!;
  expect(appUpdateTooltip(mid)).toBe("正在下载 0.1.9274 · 64%");
  expect(appUpdateSettingsSummary(mid)).toEqual({
    detail: "正在下载新版本 0.1.9274（64%）",
    actionLabel: "下载中 64%",
    tone: "accent",
    busy: true,
    primary: false,
    canRelaunch: false,
    showProgress: true,
  });

  const ready = controller.state();
  expect(ready.phase).toBe("ready");
  expect(appUpdateTooltip(ready)).toBe("重启并更新到 0.1.9274");
  expect(appUpdateSettingsSummary(ready).canRelaunch).toBe(true);
  expect(appUpdateSettingsSummary(ready).primary).toBe(true);
});

test("AccountMenu replaces refresh with Changelog and opens the scrollable multi-channel ChangelogWindow", async () => {
  const app = await openApp("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      ...UPDATE_NETWORK,
      "GET *api.github.com/repos/cairn-workspace/cairn/releases*": {
        status: 200,
        body: [
          {
            tag_name: "nsh-stable",
            name: "Cairn Native stable (0.1.9410)",
            prerelease: true,
            draft: false,
            published_at: "2026-12-22T18:18:30Z",
            body: "# Cairn Stable 0.1.9410\n\n### New\n- 正式版独立更新日志窗口 (#6792)\n### Fixed\n- 修复滚动裁切 (#6793)",
            html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable",
          },
          {
            tag_name: "nsh-canary",
            name: "Cairn Native canary (0.1.9414)",
            prerelease: true,
            draft: false,
            published_at: "2026-12-23T12:46:41Z",
            body: "# Cairn Canary 0.1.9414\n\n### Improved\n- 金丝雀渠道构建提速 (#6766)",
            html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary",
          },
        ],
      },
    },
  });

  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-changelog");
  const texts = app.texts();
  expect(texts).toContain("更新日志");
  expect(texts).not.toContain("刷新数据");

  await app.press("account-menu-changelog");
  await app.waitFor("changelog-window");
  await app.waitFor("changelog-window-scroll");
  await app.waitUntil(() => app.texts().join(" ").includes("正式版独立更新日志窗口"), { timeout: 5000 });
  expect(app.texts()).toContain("Stable");
  expect(app.texts()).toContain("Canary");
  expect(app.texts()).not.toContain("Preview");
  expect(app.texts().join(" ")).toContain("0.1.9410");
  expect(app.texts().join(" ")).toContain("2026-12-22");

  await app.press("changelog-window-github");
  expect(app.openedUrls()).toContain("https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable");

  await app.press("changelog-tab-canary");
  await app.waitUntil(() => app.texts().join(" ").includes("金丝雀渠道构建提速"), { timeout: 5000 });
  expect(app.texts().join(" ")).toContain("0.1.9414");
  await app.press("changelog-window-github");
  expect(app.openedUrls()).toContain("https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary");

  await app.press("changelog-tab-stable");
  await app.waitUntil(() => app.texts().join(" ").includes("正式版独立更新日志窗口"), { timeout: 5000 });
});

const BILINGUAL_EN_NOTES = [
  "# Cairn Stable 0.2.0",
  "2026-12-25",
  "",
  "## What's New",
  "### New",
  "- Bilingual changelog generated automatically (#6886)",
  "### Fixed",
  "- Fallback safely when localized notes are missing (#6886)",
].join("\n");

const BILINGUAL_ZH_NOTES = [
  "# Cairn Stable 0.2.0",
  "2026-12-25",
  "",
  "## What's New",
  "### New",
  "- 新增自动生成的双语更新日志 (#6886)",
  "### Fixed",
  "- 缺失中文说明时自动回退到英文 (#6886)",
].join("\n");

test("zh-CN renders notesZh when present in updated metadata", async () => {
  setLocale("zh-CN");
  const app = await launch({
    [STORAGE_KEYS.APP_VERSION]: "0.1.9",
    [STORAGE_KEYS.UPDATED_META]: JSON.stringify({
      version: "0.2.0",
      notes: BILINGUAL_EN_NOTES,
      notesZh: BILINGUAL_ZH_NOTES,
    }),
  });
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  const joined = app.texts().join(" ");
  expect(joined).toContain("新增自动生成的双语更新日志");
  expect(joined).toContain("新增");
  expect(joined).toContain("修复");
  expect(joined).not.toContain("Bilingual changelog generated automatically");
});

test("zh-CN falls back to English notes when notesZh is missing", async () => {
  setLocale("zh-CN");
  const app = await launch({
    [STORAGE_KEYS.APP_VERSION]: "0.1.9",
    [STORAGE_KEYS.UPDATED_META]: JSON.stringify({
      version: "0.2.0",
      notes: BILINGUAL_EN_NOTES,
    }),
  });
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  const joined = app.texts().join(" ");
  expect(joined).toContain("Bilingual changelog generated automatically");
  expect(joined).toContain("Fallback safely when localized notes are missing");
});

test("en-US renders English notes even when notesZh is present", async () => {
  setLocale("en-US");
  try {
    const app = await open("../bilingual-updated-notice-entry.tsx", {
      platform: "macos",
      storage: {
        [STORAGE_KEYS.APP_VERSION]: "0.1.9",
        [STORAGE_KEYS.UPDATED_META]: JSON.stringify({
          version: "0.2.0",
          notes: BILINGUAL_EN_NOTES,
          notesZh: BILINGUAL_ZH_NOTES,
        }),
      },
    });
    await app.waitFor("updated-notice");
    await app.press("updated-notice-open");
    await app.waitFor("changelog-sheet");
    const joined = app.texts().join(" ");
    expect(joined).toContain("Bilingual changelog generated automatically");
    expect(joined).toContain("New");
    expect(joined).toContain("Fixes");
    expect(joined).not.toContain("新增自动生成的双语更新日志");
  } finally {
    setLocale("zh-CN");
  }
});

test("pressing sidebar update button once upgrades directly to a newer published release", async () => {
  let remote = "0.1.9663";
  let checked = "";
  const downloaded: string[] = [];
  const installed: string[] = [];

  const app = await openApp("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: {
      os: { homedir: () => "/nobody" },
      "nsh/desktop": { "Application.quit": () => {} },
      "cairn/native": generationBridgeMocks({
        "VersionUpdater.launchStaged": async (_root: unknown, generation: string) => {
          installed.push(generation);
        },
      }),
      "nsh/updater": {
        checkForUpdate: async () => {
          checked = remote;
          return { version: remote, notes: `notes ${remote}`, canInstall: true };
        },
        downloadUpdate: async () => {
          downloaded.push(checked);
        },
      },
    },
    network: {
      ...UPDATE_NETWORK,
      "GET *latest.json": () => ({
        status: 200,
        body: { version: remote, notes: `notes ${remote}` },
      }),
    },
  });

  await app.waitFor("sidebar");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("check-update-btn");
  await app.press("check-update-btn");
  await app.waitFor("settings-update-action");
  await app.press("settings-update-action");
  await app.waitFor("sidebar-update-btn");
  expect(downloaded).toEqual(["0.1.9663"]);

  // A newer build publishes while the older update is waiting for restart.
  remote = "0.1.9665";
  await app.press("sidebar-update-btn");
  await app.waitUntil(() => installed.length === 1, { timeout: 5000 });
  expect(downloaded).toEqual(["0.1.9663", "0.1.9665"]);
  expect(installed).toEqual(["0.1.9665"]);
  expect(app.storage()[STORAGE_KEYS.UPDATED_META]).toContain("0.1.9665");
});

test("zh-CN renders loading state instead of flashing English notes while notesZh fetches asynchronously", async () => {
  setLocale("zh-CN");
  const app = await open("../updated-notice-entry.tsx", {
    platform: "macos",
    storage: {
      [STORAGE_KEYS.APP_VERSION]: "0.1.9",
      [STORAGE_KEYS.UPDATED_META]: JSON.stringify({
        version: "0.2.0",
        notes: BILINGUAL_EN_NOTES,
      }),
    },
    network: {
      "GET *latest.json": {
        status: 200,
        delay: 700,
        body: {
          version: "0.2.0",
          notes: BILINGUAL_EN_NOTES,
          notesZh: BILINGUAL_ZH_NOTES,
        },
      },
    },
  });
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  await app.waitFor("changelog-sheet-loading");
  const loadingText = app.texts().join(" ");
  expect(loadingText).not.toContain("Bilingual changelog generated automatically");
  expect(loadingText).not.toContain("Fallback safely when localized notes are missing");

  await app.waitUntil(() => app.texts().join(" ").includes("新增自动生成的双语更新日志"), { timeout: 5000 });
  expect(app.shows("changelog-sheet-loading")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("Bilingual changelog generated automatically");
});

test("downloading an update persists notesZh from updater manifest into UPDATED_META", async () => {
  const app = await openApp("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": generationBridgeMocks(),
      "nsh/updater": {
        checkForUpdate: async () => ({ version: "0.1.9670", notes: BILINGUAL_EN_NOTES, canInstall: true }),
        downloadUpdate: async () => {},
      },
    },
    network: {
      ...UPDATE_NETWORK,
      "GET *latest.json": () => ({
        status: 200,
        body: {
          version: "0.1.9670",
          notes: BILINGUAL_EN_NOTES,
          notesZh: BILINGUAL_ZH_NOTES,
        },
      }),
    },
  });
  await app.waitFor("sidebar");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("check-update-btn");
  await app.press("check-update-btn");
  await app.waitFor("settings-update-action");
  await app.press("settings-update-action");
  await app.waitFor("sidebar-update-btn");
  await app.waitUntil(
    () => (app.storage()[STORAGE_KEYS.UPDATED_META] ?? "").includes("新增自动生成的双语更新日志"),
    { timeout: 5000 },
  );
  const persisted = JSON.parse(app.storage()[STORAGE_KEYS.UPDATED_META] ?? "{}");
  expect(persisted.version).toBe("0.1.9670");
  expect(persisted.notesZh).toContain("新增自动生成的双语更新日志");
});

test("rolled-back update outcome is shown directly on the Settings update row with retry copy", async () => {
  const previousLocale = getLocale();
  try {
    setLocale("zh-CN");
    const record = JSON.stringify({
      outcome: "rolled-back",
      generation: "0.1.99-badgen",
      phase: "boot-health",
      reason: "candidate-exited-before-healthy",
      osErrorCode: null,
      archivePath: "C:\\cache\\download-candidate",
      recordedAtUnixMs: 1_700_000_000_000,
    });
    const app = await openApp("../../App.tsx", {
      platform: "windows",
      width: 1280,
      height: 820,
      storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
      modules: {
        os: { homedir: () => "/nobody" },
        "cairn/native": generationBridgeMocks({
          "VersionUpdater.lastUpdateResultJson": () => record,
        }),
        "nsh/updater": {
          checkForUpdate: async () => null,
          downloadUpdate: async () => {},
        },
      },
      network: UPDATE_NETWORK,
    });
    await app.waitFor("sidebar");
    await app.keyboard.press("mod+,");
    await app.waitFor("settings-nav-machines");
    await app.press("settings-nav-machines");
    await app.waitFor("check-update-btn");
    await app.waitUntil(() => app.texts().join(" ").includes("已自动回滚到上一可用版本"), { timeout: 5000 });
    const text = app.texts().join(" ");
    expect(text).toContain("candidate-exited-before-healthy");
    expect(text).toContain("点击重试");
  } finally {
    setLocale(previousLocale);
  }
});

test("ready update hides stale previous failure outcome in Settings General", async () => {
  const previousLocale = getLocale();
  try {
    setLocale("zh-CN");
    const record = JSON.stringify({
      outcome: "failed",
      generation: "0.1.10168",
      phase: "stage",
      reason: "no complete downloaded update archive",
      osErrorCode: null,
      archivePath: "/tmp/updates/delta-abc.tar",
      recordedAtUnixMs: 1_700_000_000_000,
    });
    const app = await openApp("../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
      modules: {
        os: { homedir: () => "/nobody" },
        "cairn/native": generationBridgeMocks({
          "VersionUpdater.lastUpdateResultJson": () => record,
        }),
        "nsh/updater": {
          checkForUpdate: async () => ({ version: "0.1.10168", notes: "修复更新", canInstall: true }),
          downloadUpdate: async () => {},
        },
      },
      network: UPDATE_NETWORK,
    });
    await app.waitFor("sidebar");
    await app.keyboard.press("mod+,");
    await app.waitFor("settings-nav-machines");
    await app.press("settings-nav-machines");
    await app.waitFor("check-update-btn");
    await app.waitUntil(() => app.texts().join(" ").includes("新版本 0.1.10168"), { timeout: 5000 });
    const text = app.texts().join(" ");
    expect(text).not.toContain("no complete downloaded update archive");
    expect(text).not.toContain("上次更新未完成");
  } finally {
    setLocale(previousLocale);
  }
});
