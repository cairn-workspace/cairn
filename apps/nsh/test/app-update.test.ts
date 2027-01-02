import { getLocale, setLocale } from "../src/i18n";
import { expect, test } from "nsh/test";
import { supportsQuitUpdateHandoff } from "../src/lib/platform/index";
import {
  CANARY_UPDATE_CHECK_INTERVAL_MS,
  compareUpdateVersions,
  createAppUpdateController,
  checkUpdateWithFallback,
  createSingleFlightUpdateCheck,
  isUpdateOperationInProgressError,
  createUpdateCheckScheduler,
  DEFAULT_FALLBACK_UPDATE_CHECK_TIMEOUT_MS,
  DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
  isTransientUpdateCheckError,
  resolveNextUpdateRetryDelayMs,
  resolveUpdateCheckTimeoutMs,
  shouldReportAppUpdateFailure,
  UPDATE_CHECK_FAST_RETRY_DELAYS_MS,
  fetchAllChannelReleases,
  fetchLatestManifestVersion,
  fetchReleaseNotesBundleForVersion,
  appUpdateOutcomeStatusText,
  formatReleaseNoteItemMarkdown,
  IDLE_APP_UPDATE,
  parseAppUpdateOutcome,
  shouldShowAppUpdateOutcomeProblem,
  parseReleaseMeta,
  parseReleaseNotesLines,
  parseStructuredReleaseNotes,
  RELEASE_CANARY_URL,
  RELEASE_STABLE_URL,
  RELEASES_API_URL,
  releasePageUrlForChannel,
  resolveAppUpdateCheckIntervalMs,
  resolveLocalizedReleaseNotes,
  resolveReleaseChannelLabel,
  resolveReleasePageUrl,
  type AppUpdateApi,
  type AppUpdateState,
} from "../src/lib/app-update";

function harness(over: Partial<AppUpdateApi> = {}) {
  const calls = { check: 0, download: 0, stage: 0, launch: 0, quitApp: 0 };
  let seq = 0;
  const api: AppUpdateApi = {
    check: async () => {
      calls.check += 1;
      return { version: "1.2.0", notes: "修好了", canInstall: true };
    },
    download: async (onProgress) => {
      calls.download += 1;
      onProgress({ received: 50, total: 100 });
      onProgress({ received: 100, total: 100 });
    },
    prepareGeneration: async (version) => {
      calls.stage += 1;
      seq += 1;
      return { generation: `${version}-gen${seq}` };
    },
    launchStaged: async () => {
      calls.launch += 1;
    },
    quitApp: () => {
      calls.quitApp += 1;
    },
    ...over,
  };
  const states: AppUpdateState[] = [];
  const controller = createAppUpdateController(api, (state) => states.push(state));
  return { calls, states, controller };
}

test("a found update downloads and is staged into a generation without touching the running app", async () => {
  const { controller, calls, states } = harness();
  await controller.check();
  expect(controller.state()).toEqual({
    phase: "ready",
    version: "1.2.0",
    notes: "修好了",
    notesZh: null,
    progress: 1,
    error: null,
  });
  expect(calls.check).toBe(1);
  expect(calls.download).toBe(1);
  expect(calls.stage).toBe(1);
  expect(calls.launch).toBe(0);
  expect(calls.quitApp).toBe(0);
  expect(states[0].phase).toBe("checking");
  expect(states[states.length - 1].phase).toBe("ready");
});

test("nothing to install stays idle and never downloads", async () => {
  const none = harness({ check: async () => null });
  await none.controller.check();
  expect(none.controller.state()).toEqual(IDLE_APP_UPDATE);
  expect(none.calls.download).toBe(0);

  const manual = harness({ check: async () => ({ version: "1.2.0", canInstall: false }) });
  await manual.controller.check();
  expect(manual.controller.state()).toEqual(IDLE_APP_UPDATE);
  expect(manual.calls.download).toBe(0);
});

test("cancelling a download goes back to idle and never stages or launches", async () => {
  let started = false;
  const { controller, calls } = harness({
    download: (_onProgress, signal) =>
      new Promise<void>((_resolve, reject) => {
        started = true;
        signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  const running = controller.check();
  while (!started) await new Promise((resolve) => setTimeout(resolve, 0));
  controller.cancel();
  await running;
  expect(controller.state()).toEqual(IDLE_APP_UPDATE);
  expect(calls.stage).toBe(0);
  expect(calls.launch).toBe(0);
  expect(calls.quitApp).toBe(0);
});

test("a failed download reports the error and never stages or launches", async () => {
  const { controller, calls } = harness({
    download: async () => {
      throw new Error("网络断了");
    },
  });
  await controller.check();
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toBe("网络断了");
  expect(calls.stage).toBe(0);
  expect(calls.launch).toBe(0);
  expect(calls.quitApp).toBe(0);
});

test("relaunch only acts once the update is ready", async () => {
  const { controller, calls } = harness();
  await controller.relaunch();
  expect(calls.launch).toBe(0);
  expect(calls.quitApp).toBe(0);
});

test("a later check keeps the waiting update, and takes a newer one", async () => {
  let version = "1.2.0";
  const { controller, calls, states } = harness({ check: async () => ({ version, canInstall: true }) });
  await controller.check();
  const published = states.length;
  await controller.check();
  expect(states.length).toBe(published);
  expect(calls.download).toBe(1);
  version = "1.3.0";
  await controller.check();
  expect(controller.state().version).toBe("1.3.0");
  expect(calls.download).toBe(2);
  expect(calls.stage).toBe(2);
});

test("a check that cannot reach the release keeps the waiting update", async () => {
  let online = true;
  const { controller } = harness({
    check: async () => {
      if (!online) throw new Error("offline");
      return { version: "1.2.0", canInstall: true };
    },
  });
  await controller.check();
  online = false;
  await controller.check();
  expect(controller.state().phase).toBe("ready");
});

test("relaunch launches the staged generation and quits current app once ready", async () => {
  const { controller, calls } = harness();
  await controller.check();
  await controller.relaunch();
  expect(calls.launch).toBe(1);
  expect(calls.quitApp).toBe(1);
  expect(controller.state().phase).toBe("installing");
});

test("a generation that cannot be staged reports why and never launches", async () => {
  const { controller, calls } = harness({
    prepareGeneration: async () => {
      throw new Error("移不动应用");
    },
  });
  await controller.check();
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toBe("移不动应用");
  expect(calls.launch).toBe(0);
  expect(calls.quitApp).toBe(0);
});

test("a second check while one is running does nothing", async () => {
  let checks = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { controller } = harness({
    check: async () => {
      checks += 1;
      await gate;
      return { version: "1.2.0", canInstall: true };
    },
  });
  const first = controller.check();
  await controller.check();
  release();
  await first;
  expect(checks).toBe(1);
});

test("release channel label and URL follow updater manifest URL", () => {
  expect(resolveReleaseChannelLabel("https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json")).toBe("Canary");
  expect(resolveReleasePageUrl("https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json")).toBe(RELEASE_CANARY_URL);
  expect(resolveReleaseChannelLabel("https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json")).toBe("Stable");
  expect(resolveReleasePageUrl("https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json")).toBe(RELEASE_STABLE_URL);
  expect(resolveReleaseChannelLabel(null)).toBe("Stable");
  expect(resolveReleasePageUrl(undefined)).toBe(RELEASE_STABLE_URL);
});

test("parseReleaseNotesLines strips bullet prefixes and blank lines", () => {
  expect(parseReleaseNotesLines("- 修复进度环闪烁\n\n* 新增应用内更新说明\n• 优化冷启动\n")).toEqual([
    "修复进度环闪烁",
    "新增应用内更新说明",
    "优化冷启动",
  ]);
  expect(parseReleaseNotesLines(null)).toEqual([]);
  expect(parseReleaseNotesLines("   \n  ")).toEqual([]);
});

test("parseStructuredReleaseNotes parses bilingual categories, strips details, and splits PR numbers", () => {
  const md = [
    "# Cairn Canary 0.1.9290",
    "> Published automatically",
    "## English",
    "### New",
    "- add canvas rings (#6596)",
    "### Fixed",
    "- avoid flicker (#6597)",
    "## 中文说明",
    "### 新增",
    "- 进度环迁移至原生 Canvas (#6596)",
    "### 修复",
    "- 消除下载闪烁 (#6597)",
    "<details>",
    "<summary>Internal</summary>",
    "- chore: internal",
    "</details>",
    "## Install / 安装",
    "- curl example",
  ].join("\n");

  expect(parseStructuredReleaseNotes(md, "zh")).toEqual([
    { kind: "new", label: "新增", items: [{ text: "进度环迁移至原生 Canvas", pr: "#6596" }] },
    { kind: "fixed", label: "修复", items: [{ text: "消除下载闪烁", pr: "#6597" }] },
  ]);
  expect(parseStructuredReleaseNotes(md, "en")).toEqual([
    { kind: "new", label: "New", items: [{ text: "add canvas rings", pr: "#6596" }] },
    { kind: "fixed", label: "Fixes", items: [{ text: "avoid flicker", pr: "#6597" }] },
  ]);
  expect(parseStructuredReleaseNotes("Cairn Canary (金丝雀版) 0.1.9290: 0 user-facing update(s), 0 internal change(s).", "zh")).toEqual([]);
});

test("parseStructuredReleaseNotes parses topic prefixes, Improvements/Fixes, and inline code", () => {
  const md = [
    "# Multiple Claude and ChatGPT accounts",
    "2026-12-24",
    "## English",
    "### New",
    "- **Chat:** Type `/side` to open a side chat",
    "### Improvements",
    "- Updater: Show download progress in toast (#6572)",
    "### Fixes",
    "- Files: Fixed links breaking after moving folders",
  ].join("\n");

  expect(parseReleaseMeta(md)).toEqual({
    headline: "Multiple Claude and ChatGPT accounts",
    date: "2026-12-24",
  });
  const sections = parseStructuredReleaseNotes(md, "en");
  expect(sections).toEqual([
    { kind: "new", label: "New", items: [{ topic: "Chat", separator: ":", text: "Type `/side` to open a side chat" }] },
    { kind: "improved", label: "Improvements", items: [{ topic: "Updater", separator: ":", text: "Show download progress in toast", pr: "#6572" }] },
    { kind: "fixed", label: "Fixes", items: [{ topic: "Files", separator: ":", text: "Fixed links breaking after moving folders" }] },
  ]);
  expect(formatReleaseNoteItemMarkdown(sections[0]!.items[0]!)).toBe("**Chat:** Type `/side` to open a side chat");
  expect(formatReleaseNoteItemMarkdown(sections[1]!.items[0]!)).toBe("**Updater:** Show download progress in toast #6572");
});

test("fetchAllChannelReleases keeps Stable and Canary and ignores drafts and everything else", async () => {
  const fetcher = async () =>
    new Response(
      JSON.stringify([
        {
          tag_name: "nsh-stable",
          name: "Cairn Native stable (0.1.9410)",
          prerelease: true,
          draft: false,
          published_at: "2026-12-22T18:18:30Z",
          body: "# Cairn Stable 0.1.9410\n\n### New\n- stable feature (#10)",
          html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable",
        },
        {
          tag_name: "nsh-canary",
          name: "Cairn Native canary (0.1.9414)",
          prerelease: true,
          draft: false,
          published_at: "2026-12-23T12:46:41Z",
          body: "# Cairn Canary 0.1.9414\n\n### Fixed\n- canary fix (#11)",
          html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary",
        },
        {
          tag_name: "v1.1.0",
          name: "Draft",
          prerelease: false,
          draft: true,
          body: "draft",
        },
        {
          tag_name: "runner-artifacts",
          name: "Runner prebuilt artifacts",
          prerelease: true,
          draft: false,
          body: "artifact",
        },
      ]),
      { status: 200 },
    );

  const res = await fetchAllChannelReleases(fetcher as typeof fetch);
  expect(res.usedFallback).toBe(false);
  expect(res.releases.canary.map((r) => r.version)).toEqual(["0.1.9414"]);
  expect(res.releases.stable.map((r) => r.version)).toEqual(["0.1.9410"]);
  expect(releasePageUrlForChannel("canary")).toBe(RELEASE_CANARY_URL);
  expect(releasePageUrlForChannel("stable")).toBe(RELEASE_STABLE_URL);
});

test("fetchAllChannelReleases falls back to local updatedMeta or latest.json when GitHub API fails", async () => {
  const failingLocal = async () => new Response("rate limited", { status: 403 });
  const localRes = await fetchAllChannelReleases(failingLocal as typeof fetch, {
    channel: "stable",
    version: "0.1.9400",
    notes: "### Fixed\n- offline note",
  });
  expect(localRes.usedFallback).toBe(true);
  expect(localRes.releases.stable[0]?.version).toBe("0.1.9400");
  expect(localRes.releases.stable[0]?.notes).toContain("offline note");
  expect(localRes.releases.canary).toEqual([]);

  const manifestFetcher = async (input: string | URL | Request) => {
    const url = String(input);
    if (url === RELEASES_API_URL) return new Response("error", { status: 500 });
    return new Response(JSON.stringify({ version: "0.1.9401", notes: "### New\n- manifest fallback" }), { status: 200 });
  };
  const manifestRes = await fetchAllChannelReleases(manifestFetcher as typeof fetch, {
    channel: "canary",
    manifestUrls: ["https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json"],
  });
  expect(manifestRes.usedFallback).toBe(true);
  expect(manifestRes.releases.canary[0]?.version).toBe("0.1.9401");
  expect(manifestRes.releases.canary[0]?.notes).toContain("manifest fallback");
});

test("resolveLocalizedReleaseNotes selects notesZh for zh-CN, falls back to notes, and uses notes for en-US", () => {
  const enNotes = "## What's New\n### New\n- Bilingual changelog (#6886)";
  const zhNotes = "## What's New\n### New\n- 双语更新日志 (#6886)";

  expect(resolveLocalizedReleaseNotes(enNotes, zhNotes, "zh-CN")).toBe(zhNotes);
  expect(resolveLocalizedReleaseNotes(enNotes, null, "zh-CN")).toBe(enNotes);
  expect(resolveLocalizedReleaseNotes(enNotes, "   \n  ", "zh-CN")).toBe(enNotes);
  expect(resolveLocalizedReleaseNotes(enNotes, zhNotes, "en-US")).toBe(enNotes);
  expect(resolveLocalizedReleaseNotes(enNotes, null, "en-US")).toBe(enNotes);
});

test("fetchReleaseNotesBundleForVersion and fetchAllChannelReleases hydrate optional notesZh from latest.json", async () => {
  const manifestUrl = "https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json";
  const fetcher = async (input: string | URL) => {
    const url = String(input);
    if (url === RELEASES_API_URL) {
      return new Response(
        JSON.stringify([
          {
            tag_name: "nsh-stable",
            name: "Cairn Native stable (0.1.9430)",
            prerelease: true,
            draft: false,
            published_at: "2026-12-25T00:00:00Z",
            body: "# Cairn Stable 0.1.9430\n\n### New\n- Bilingual release notes (#6886)",
            html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-stable",
          },
        ]),
        { status: 200 },
      );
    }
    if (url === manifestUrl) {
      return new Response(
        JSON.stringify({
          version: "0.1.9430",
          notes: "# Cairn Stable 0.1.9430\n\n### New\n- Bilingual release notes (#6886)",
          notesZh: "# Cairn Stable 0.1.9430\n\n### New\n- 双语更新日志 (#6886)",
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const bundle = await fetchReleaseNotesBundleForVersion([manifestUrl], "0.1.9430", fetcher as typeof fetch);
  expect(bundle?.notes).toContain("Bilingual release notes");
  expect(bundle?.notesZh).toContain("双语更新日志");

  const releases = await fetchAllChannelReleases(fetcher as typeof fetch, {
    channel: "stable",
    manifestUrls: [manifestUrl],
  });
  expect(releases.usedFallback).toBe(false);
  expect(releases.releases.stable[0]?.notes).toContain("Bilingual release notes");
  expect(releases.releases.stable[0]?.notesZh).toContain("双语更新日志");
});

test("relaunch peeks latest manifest and upgrades to newer release in a single click", async () => {
  let remote = "0.1.9663";
  const downloaded: string[] = [];
  const installed: string[] = [];
  let checkedVersion = "";

  const { controller, calls } = harness({
    peekLatestVersion: async () => remote,
    check: async () => {
      calls.check += 1;
      checkedVersion = remote;
      return { version: remote, notes: `notes ${remote}`, canInstall: true };
    },
    download: async (onProgress) => {
      calls.download += 1;
      downloaded.push(checkedVersion);
      onProgress({ received: 100, total: 100 });
    },
    prepareGeneration: async (version) => {
      calls.stage += 1;
      return { generation: `gen-${version}` };
    },
    launchStaged: async (input) => {
      calls.launch += 1;
      installed.push(input.version);
      expect(input.generation).toBe(`gen-${input.version}`);
    },
  });

  await controller.check();
  expect(controller.state().version).toBe("0.1.9663");
  expect(downloaded).toEqual(["0.1.9663"]);

  remote = "0.1.9665";
  await controller.relaunch();
  expect(downloaded).toEqual(["0.1.9663", "0.1.9665"]);
  expect(installed).toEqual(["0.1.9665"]);
  expect(calls.launch).toBe(1);
  expect(calls.quitApp).toBe(1);
  expect(calls.stage).toBe(2);
});

test("relaunch installs the already-ready archive on same version, stale mirror, error, or timeout", async () => {
  const cases: Array<{
    name: string;
    peek: AppUpdateApi["peekLatestVersion"];
  }> = [
    { name: "same", peek: async () => "0.1.9663" },
    { name: "stale", peek: async () => "0.1.9660" },
    {
      name: "throw",
      peek: async () => {
        throw new Error("network down");
      },
    },
    {
      name: "timeout",
      peek: (signal) =>
        new Promise<string | null>((resolve) => {
          signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
    },
  ];

  for (const item of cases) {
    const installed: string[] = [];
    const calls = { check: 0, download: 0, launch: 0, quitApp: 0 };
    const controller = createAppUpdateController(
      {
        peekLatestVersion: item.peek,
        check: async () => {
          calls.check += 1;
          return { version: "0.1.9663", canInstall: true };
        },
        download: async () => {
          calls.download += 1;
        },
        prepareGeneration: async (version) => ({ generation: `gen-${version}` }),
        launchStaged: async (input) => {
          calls.launch += 1;
          installed.push(input.version);
        },
        quitApp: () => {
          calls.quitApp += 1;
        },
      },
      () => {},
      { relaunchRecheckTimeoutMs: 25 },
    );
    await controller.check();
    await controller.relaunch();
    expect({ name: item.name, check: calls.check }).toEqual({ name: item.name, check: 1 });
    expect({ name: item.name, download: calls.download }).toEqual({ name: item.name, download: 1 });
    expect({ name: item.name, launch: calls.launch }).toEqual({ name: item.name, launch: 1 });
    expect({ name: item.name, quitApp: calls.quitApp }).toEqual({ name: item.name, quitApp: 1 });
    expect({ name: item.name, installed }).toEqual({ name: item.name, installed: ["0.1.9663"] });
  }
});

test("relaunch handles cancel and download failure for the newer version without launching", async () => {
  let remote = "0.1.9663";
  let startedSecond = false;
  let attempt = 0;
  let restarted = 0;
  const controllerCancel = createAppUpdateController(
    {
      peekLatestVersion: async () => remote,
      check: async () => ({ version: remote, canInstall: true }),
      download: (_onProgress, signal) => {
        attempt += 1;
        if (attempt === 1) return Promise.resolve();
        return new Promise<void>((_resolve, reject) => {
          startedSecond = true;
          signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      prepareGeneration: async (version) => ({ generation: `gen-${version}` }),
      launchStaged: async () => {
        restarted += 1;
      },
      quitApp: () => {},
    },
    () => {},
  );
  await controllerCancel.check();
  remote = "0.1.9665";
  const relaunching = controllerCancel.relaunch();
  while (!startedSecond) await new Promise((resolve) => setTimeout(resolve, 0));
  controllerCancel.cancel();
  await relaunching;
  expect(controllerCancel.state()).toEqual(IDLE_APP_UPDATE);
  expect(restarted).toBe(0);

  let failAttempt = 0;
  let failRestart = 0;
  const controllerFail = createAppUpdateController(
    {
      peekLatestVersion: async () => "0.1.9665",
      check: async () => ({ version: failAttempt === 0 ? "0.1.9663" : "0.1.9665", canInstall: true }),
      download: async () => {
        failAttempt += 1;
        if (failAttempt === 2) throw new Error("disk full");
      },
      prepareGeneration: async (version) => ({ generation: `gen-${version}` }),
      launchStaged: async () => {
        failRestart += 1;
      },
      quitApp: () => {},
    },
    () => {},
  );
  await controllerFail.check();
  await controllerFail.relaunch();
  expect(controllerFail.state().phase).toBe("failed");
  expect(controllerFail.state().version).toBe("0.1.9665");
  expect(controllerFail.state().error).toBe("disk full");
  expect(failRestart).toBe(0);
});

test("relaunch without peekLatestVersion falls back to api.check and keeps ready version on error", async () => {
  let online = true;
  let remote = "0.1.9663";
  let checked = "";
  const installed: string[] = [];
  const { controller } = harness({
    check: async () => {
      if (!online) throw new Error("offline");
      checked = remote;
      return { version: remote, canInstall: true };
    },
    launchStaged: async (input) => {
      installed.push(input.version);
    },
  });
  await controller.check();
  online = false;
  await controller.relaunch();
  expect(installed).toEqual(["0.1.9663"]);

  online = true;
  remote = "0.1.9665";
  const c2 = createAppUpdateController(
    {
      check: async () => {
        checked = remote;
        return { version: remote, canInstall: true };
      },
      download: async () => {},
      prepareGeneration: async (version) => ({ generation: `gen-${version}` }),
      launchStaged: async () => {
        installed.push(checked);
      },
      quitApp: () => {},
    },
    () => {},
  );
  await c2.check();
  remote = "0.1.9666";
  await c2.relaunch();
  expect(installed).toEqual(["0.1.9663", "0.1.9666"]);
});

test("check while ready ignores older versions from a stale mirror", async () => {
  let remote = "1.2.0";
  const { controller, calls } = harness({
    check: async () => ({ version: remote, canInstall: true }),
  });
  await controller.check();
  remote = "1.1.0";
  await controller.check();
  expect(controller.state().phase).toBe("ready");
  expect(controller.state().version).toBe("1.2.0");
  expect(calls.download).toBe(1);
});

test("resolveAppUpdateCheckIntervalMs polls Canary every 15m and Stable every 60m", () => {
  expect(resolveAppUpdateCheckIntervalMs("https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json")).toBe(
    CANARY_UPDATE_CHECK_INTERVAL_MS,
  );
  expect(resolveAppUpdateCheckIntervalMs("https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json")).toBe(
    DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  );
  expect(resolveAppUpdateCheckIntervalMs(null)).toBe(DEFAULT_UPDATE_CHECK_INTERVAL_MS);
  expect(CANARY_UPDATE_CHECK_INTERVAL_MS).toBe(15 * 60 * 1000);
  expect(DEFAULT_UPDATE_CHECK_INTERVAL_MS).toBe(60 * 60 * 1000);
});

test("fetchLatestManifestVersion picks highest semver across sources and handles errors cleanly", async () => {
  const sources = [
    { id: "mirror", channel: "mirror", label: "mirror", url: "https://mirror.example/nsh-canary/latest.json" },
    { id: "github", label: "GitHub Releases", url: "https://github.example/nsh-canary/latest.json" },
  ];
  const fetcher = async (input: string | URL) => {
    const url = String(input);
    if (url.includes("mirror.example")) {
      return new Response(JSON.stringify({ version: "0.1.9663" }), { status: 200 });
    }
    return new Response(JSON.stringify({ version: "0.1.9665" }), { status: 200 });
  };
  expect(await fetchLatestManifestVersion(sources, undefined, fetcher as typeof fetch)).toEqual({
    version: "0.1.9665",
    sourceId: "github",
  });

  const failingFetcher = async () => new Response("err", { status: 503 });
  expect(await fetchLatestManifestVersion(sources, undefined, failingFetcher as typeof fetch)).toBeNull();
  expect(compareUpdateVersions("0.1.9665", "0.1.9663")).toBe(1);
  expect(compareUpdateVersions("0.1.9663", "0.1.9663")).toBe(0);
  expect(compareUpdateVersions("0.1.9660", "0.1.9663")).toBe(-1);
});

test("deterministic seeded interleaving property test preserves relaunch freshness and lock invariants", async () => {
  function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  for (let seed = 1; seed <= 40; seed += 1) {
    const rng = mulberry32(seed);
    let remote = 1;
    let online = true;
    let staleMirror = false;
    let failNextDownload = false;
    let nshLockHeld = false;
    let nshArchive = 0;
    let highestReady = 0;
    let lastChecked = 0;

    const acquireLock = () => {
      if (nshLockHeld) throw new Error(`concurrent nsh-core op at seed=${seed}`);
      nshLockHeld = true;
    };
    const releaseLock = () => {
      nshLockHeld = false;
    };

    const controller = createAppUpdateController(
      {
        peekLatestVersion: async () => {
          if (!online) throw new Error("offline");
          const offered = staleMirror && remote > 1 ? 1 : remote;
          return `0.1.${offered}`;
        },
        check: async () => {
          acquireLock();
          try {
            if (!online) throw new Error("offline");
            const offered = staleMirror && remote > 1 ? 1 : remote;
            lastChecked = offered;
            return { version: `0.1.${offered}`, canInstall: true };
          } finally {
            releaseLock();
          }
        },
        download: async () => {
          acquireLock();
          try {
            if (failNextDownload) {
              failNextDownload = false;
              throw new Error("download failed");
            }
            nshArchive = lastChecked;
          } finally {
            releaseLock();
          }
        },
        prepareGeneration: async (version) => {
          if (nshLockHeld) throw new Error(`stage must not hold nsh download lock seed=${seed}`);
          if (nshArchive === 0) throw new Error(`prepareGeneration without archive seed=${seed}`);
          return { generation: `g-${version}` };
        },
        launchStaged: async (input) => {
          if (!input.generation.startsWith("g-")) throw new Error(`launch without staged generation seed=${seed}`);
          const installedNum = Number(input.version.split(".")[2]);
          if (online && !staleMirror && installedNum < remote) {
            throw new Error(`stale install ${installedNum} < ${remote} at seed=${seed}`);
          }
        },
        quitApp: () => {},
      },
      (next) => {
        if (next.phase === "ready" && next.version) {
          const num = Number(next.version.split(".")[2]);
          if (num < highestReady) {
            throw new Error(`downgraded ready ${num} < ${highestReady} at seed=${seed}`);
          }
          highestReady = num;
        }
      },
    );

    for (let step = 0; step < 16; step += 1) {
      const r = rng();
      if (r < 0.25) {
        remote += 1;
      } else if (r < 0.4) {
        online = !online;
      } else if (r < 0.55) {
        staleMirror = !staleMirror;
      } else if (r < 0.65) {
        failNextDownload = true;
      } else if (r < 0.85) {
        await controller.check();
      } else {
        const beforePhase = controller.state().phase;
        await controller.relaunch();
        if (beforePhase === "ready" && controller.state().phase === "installing") {
          break;
        }
      }
      expect(nshLockHeld).toBe(false);
    }
  }
});

test("generation stage failure surfaces immediately without hammering locked files, manual retry works", async () => {
  let attempts = 0;
  const { controller, calls } = harness({
    prepareGeneration: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Access is denied. (os error 5)");
      return { generation: "0.1.2-okgen" };
    },
  });
  await controller.check({ manual: true });
  expect(attempts).toBe(1);
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toContain("os error 5");
  expect(calls.launch).toBe(0);
  expect(calls.quitApp).toBe(0);

  // Immediate manual retry bypasses cooldown and activates the staged generation cleanly.
  await controller.check({ manual: true });
  expect(attempts).toBe(2);
  expect(controller.state().phase).toBe("ready");
  await controller.relaunch();
  expect(calls.launch).toBe(1);
  expect(calls.quitApp).toBe(1);
});

test("automatic checks back off failed version during cooldown while manual retry bypasses it", async () => {
  let clock = 1_000;
  let attempts = 0;
  const nativeBackoffCalls: string[] = [];
  const { controller } = harnessController();
  function harnessController() {
    const c = createAppUpdateController(
      {
        check: async () => ({ version: "1.4.0", canInstall: true }),
        download: async () => {},
        prepareGeneration: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("disk full");
          return { generation: "gen-1.4.0-fixed" };
        },
        launchStaged: async () => {},
        quitApp: () => {},
        shouldBackOff: async (version) => {
          nativeBackoffCalls.push(version);
          return false;
        },
      },
      () => {},
      { autoRetryCooldownMs: 60_000, nowMs: () => clock },
    );
    return { controller: c };
  }

  await controller.check({ manual: true });
  expect(attempts).toBe(1);
  expect(controller.state().phase).toBe("failed");

  clock += 5_000;
  await controller.check();
  expect(attempts).toBe(1);

  await controller.check({ manual: true });
  expect(attempts).toBe(2);
  expect(controller.state().phase).toBe("ready");

  expect(nativeBackoffCalls.length).toBe(0);
});

test("cross-session shouldBackOff prevents auto re-download loop of a rolled-back version", async () => {
  let stages = 0;
  const { controller } = harness({
    prepareGeneration: async (version) => {
      stages += 1;
      return { generation: `gen-${version}` };
    },
    shouldBackOff: async (version) => version === "1.2.0",
  });
  await controller.check();
  expect(stages).toBe(0);
  expect(controller.state().phase).toBe("idle");

  await controller.check({ manual: true });
  expect(stages).toBe(1);
  expect(controller.state().phase).toBe("ready");
});

test("relaunch watchdog recovers from silent non-exit when outer launch did not exit current app", async () => {
  const previousLocale = getLocale();
  try {
    setLocale("en-US");
    let quits = 0;
    const controller = createAppUpdateController(
      {
        check: async () => ({ version: "1.3.0", notes: "fix", canInstall: true }),
        download: async (onProgress) => onProgress({ received: 10, total: 10 }),
        prepareGeneration: async (version) => ({ generation: `gen-${version}` }),
        launchStaged: async () => {},
        quitApp: () => {
          quits += 1;
        },
      },
      () => {},
      { relaunchWatchdogMs: 30 },
    );
    await controller.check();
    await controller.relaunch();
    expect(quits).toBe(1);
    expect(controller.state().phase).toBe("installing");
    await new Promise((r) => setTimeout(r, 80));
    expect(controller.state().phase).toBe("failed");
    expect(controller.state().error).toBe(
      "App did not restart after install; please retry or restart Cairn manually.",
    );
    await controller.check({ manual: true });
    expect(controller.state().phase).toBe("ready");

    setLocale("zh-CN");
    await controller.relaunch();
    expect(controller.state().phase).toBe("installing");
    await new Promise((r) => setTimeout(r, 80));
    expect(controller.state().phase).toBe("failed");
    expect(controller.state().error).toBe("安装后应用未自动重启，请重试或手动重启 Cairn。");
  } finally {
    setLocale(previousLocale);
  }
});

test("parseAppUpdateOutcome and appUpdateOutcomeStatusText surface rollback and failure accurately", () => {
  const previousLocale = getLocale();
  try {
    const rolledBackJson = JSON.stringify({
      outcome: "rolled-back",
      generation: "0.1.99-badgen",
      phase: "boot-health",
      reason: "candidate-exited-before-healthy",
      osErrorCode: null,
      archivePath: "C:\\Cairn\\download-abc",
      recordedAtUnixMs: 1_700_000_000_000,
    });
    const rb = parseAppUpdateOutcome(rolledBackJson);
    expect(rb).not.toBeNull();
    expect(rb?.archivePath).toBe("C:\\Cairn\\download-abc");

    setLocale("zh-CN");
    const zhRb = appUpdateOutcomeStatusText(rb);
    expect(zhRb).toContain("已自动回滚到上一可用版本");
    expect(zhRb).toContain("candidate-exited-before-healthy");
    expect(zhRb).toContain("点击重试");

    const failedWithCode = parseAppUpdateOutcome(
      JSON.stringify({
        outcome: "failed",
        generation: "0.1.99-badgen",
        phase: "stage",
        reason: "Access is denied",
        osErrorCode: 5,
        archivePath: "C:\\Cairn\\download-bad",
        recordedAtUnixMs: 1_700_000_000_100,
      }),
    );
    const zhFail = appUpdateOutcomeStatusText(failedWithCode);
    expect(zhFail).toContain("上次更新未完成");
    expect(zhFail).toContain("(code 5)");
    expect(zhFail).toContain("点击重试");

    setLocale("en-US");
    expect(appUpdateOutcomeStatusText(rb)).toContain("rolled back");

    const okJson = JSON.stringify({
      outcome: "ok",
      generation: "0.1.99-good",
      phase: "boot-health",
      reason: null,
      osErrorCode: null,
      archivePath: "C:\\Cairn\\download-ok",
      recordedAtUnixMs: 1_700_000_000_200,
    });
    expect(appUpdateOutcomeStatusText(parseAppUpdateOutcome(okJson))).toBeNull();

    // Malformed or incomplete records never surface misleading banners.
    expect(parseAppUpdateOutcome("")).toBeNull();
    expect(parseAppUpdateOutcome("{broken")).toBeNull();
    expect(parseAppUpdateOutcome("{}")).toBeNull();
    expect(parseAppUpdateOutcome(JSON.stringify({ outcome: "unknown", generation: "g", phase: "p", archivePath: "a", recordedAtUnixMs: 1 }))).toBeNull();
    expect(parseAppUpdateOutcome(JSON.stringify({ outcome: "failed", generation: "g", phase: "p", reason: "r", osErrorCode: null, archivePath: "", recordedAtUnixMs: 1 }))).toBeNull();
  } finally {
    setLocale(previousLocale);
  }
});

test("deterministic seeded interleaving of generation staging, cooldown and manual retries preserves invariants", async () => {
  function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  for (let seed = 1; seed <= 30; seed += 1) {
    const rng = mulberry32(seed);
    let clock = 100_000;
    let failNextStage = false;
    let nextVersion = 0;
    const stagedRef: { current: { generation: string; version: string } | null } = { current: null };
    const launched: string[] = [];
    let quits = 0;

    const controller = createAppUpdateController(
      {
        check: async () => {
          nextVersion += 1;
          return { version: `1.0.${nextVersion}`, canInstall: true };
        },
        download: async () => {},
        prepareGeneration: async (version) => {
          if (failNextStage) {
            failNextStage = false;
            throw new Error("Access is denied. (os error 5)");
          }
          const generation = `${version}-h${version.split(".")[2]}`;
          stagedRef.current = { generation, version };
          return { generation };
        },
        launchStaged: async (input) => {
          const currentStaged = stagedRef.current;
          if (!currentStaged || input.generation !== currentStaged.generation) {
            throw new Error(`launched un-staged generation ${input.generation}`);
          }
          launched.push(input.version);
        },
        quitApp: () => {
          quits += 1;
        },
        shouldBackOff: async () => false,
      },
      () => {},
      { autoRetryCooldownMs: 10_000, nowMs: () => clock },
    );

    for (let step = 0; step < 40; step += 1) {
      clock += Math.floor(rng() * 8_000);
      const r = rng();
      if (r < 0.25) {
        failNextStage = true;
      } else if (r < 0.6) {
        await controller.check();
      } else if (r < 0.8) {
        await controller.check({ manual: true });
      } else {
        await controller.relaunch();
        if (controller.state().phase === "installing") {
          break;
        }
      }
      expect(quits).toBe(launched.length);
      if (controller.state().phase === "ready") {
        expect(stagedRef.current?.version).toBe(controller.state().version);
      }
    }
  }
});

test("fetchAllChannelReleases hydrates notesZh from manifest in local fallback mode", async () => {
  const fetcher = async (input: string | URL) => {
    const url = String(input);
    if (new URL(url).hostname === "api.github.com") return new Response("error", { status: 503 });
    return new Response(
      JSON.stringify({
        version: "0.2.0",
        notes: "## What's New\n- English item",
        notesZh: "## 更新内容\n- 中文条目",
      }),
      { status: 200 },
    );
  };
  const res = await fetchAllChannelReleases(fetcher as typeof fetch, {
    channel: "stable",
    version: "0.2.0",
    notes: "## What's New\n- English item",
    notesZh: null,
    manifestUrls: ["https://cdn.example.com/nsh-stable/latest.json"],
  });
  expect(res.usedFallback).toBe(true);
  expect(res.releases.stable[0]?.notesZh).toContain("中文条目");
});

test("DEFAULT_FALLBACK_UPDATE_CHECK_TIMEOUT_MS gives slow GitHub Releases checks headroom beyond 8s", () => {
  expect(DEFAULT_FALLBACK_UPDATE_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
});

test("isTransientUpdateCheckError distinguishes timeout/network failures from abort and signature errors", () => {
  expect(isTransientUpdateCheckError("Update check timed out for GitHub Releases after 15000ms")).toBe(true);
  expect(isTransientUpdateCheckError(new Error("fetch failed: ECONNRESET"))).toBe(true);
  expect(isTransientUpdateCheckError("HTTP 503 Service Unavailable")).toBe(true);
  expect(isTransientUpdateCheckError("Ed25519 signature verification failed")).toBe(false);
  const abortErr = new Error("aborted");
  abortErr.name = "AbortError";
  expect(isTransientUpdateCheckError(abortErr)).toBe(false);
  expect(isTransientUpdateCheckError("invalid manifest format")).toBe(false);
  expect(isTransientUpdateCheckError(null)).toBe(false);
});

test("resolveNextUpdateRetryDelayMs follows bounded short backoff sequence", () => {
  expect(UPDATE_CHECK_FAST_RETRY_DELAYS_MS).toEqual([15_000, 30_000, 60_000]);
  expect(resolveNextUpdateRetryDelayMs(0)).toBeNull();
  expect(resolveNextUpdateRetryDelayMs(1)).toBe(15_000);
  expect(resolveNextUpdateRetryDelayMs(2)).toBe(30_000);
  expect(resolveNextUpdateRetryDelayMs(3)).toBe(60_000);
  expect(resolveNextUpdateRetryDelayMs(4)).toBeNull();
});

test("createUpdateCheckScheduler schedules fast backoff retries after transient failures and resets on recovery", () => {
  type TimerEntry = { delayMs: number; fn: () => void; cleared: boolean; interval: boolean };
  const timeouts = new Map<ReturnType<typeof setTimeout>, TimerEntry>();
  const intervals = new Map<ReturnType<typeof setInterval>, TimerEntry>();
  const timers: TimerEntry[] = [];
  let checks = 0;

  const scheduler = createUpdateCheckScheduler({
    intervalMs: 15 * 60 * 1000,
    firstCheckMs: 5_000,
    onCheck: () => {
      checks += 1;
    },
    setTimeoutFn: (fn, delayMs) => {
      const handle = setTimeout(() => {}, 60_000);
      const entry: TimerEntry = { delayMs: delayMs ?? 0, fn, cleared: false, interval: false };
      timeouts.set(handle, entry);
      timers.push(entry);
      return handle;
    },
    clearTimeoutFn: (id) => {
      if (id === undefined) return;
      const found = timeouts.get(id);
      if (found) found.cleared = true;
      clearTimeout(id);
    },
    setIntervalFn: (fn, delayMs) => {
      const handle = setInterval(() => {}, 60_000);
      const entry: TimerEntry = { delayMs: delayMs ?? 0, fn, cleared: false, interval: true };
      intervals.set(handle, entry);
      timers.push(entry);
      return handle;
    },
    clearIntervalFn: (id) => {
      if (id === undefined) return;
      const found = intervals.get(id);
      if (found) found.cleared = true;
      clearInterval(id);
    },
  });

  try {
    scheduler.start();
    expect(timers.filter((entry) => !entry.interval).map((entry) => entry.delayMs)).toEqual([5_000]);
    expect(timers.filter((entry) => entry.interval).map((entry) => entry.delayMs)).toEqual([15 * 60 * 1000]);

    const transientFailure = {
      phase: "failed" as const,
      version: null,
      error: "Update check timed out for GitHub Releases after 15000ms",
    };
    expect(scheduler.noteCheckOutcome(transientFailure)).toBe(15_000);
    const retry1 = timers[timers.length - 1];
    expect(retry1?.delayMs).toBe(15_000);
    retry1?.fn();
    expect(checks).toBe(1);

    expect(scheduler.noteCheckOutcome(transientFailure)).toBe(30_000);
    expect(scheduler.noteCheckOutcome(transientFailure)).toBe(60_000);
    expect(scheduler.noteCheckOutcome(transientFailure)).toBeNull();

    expect(
      scheduler.noteCheckOutcome({
        phase: "idle",
        version: null,
        error: null,
      }),
    ).toBeNull();
    expect(scheduler.noteCheckOutcome(transientFailure)).toBe(15_000);

    expect(
      scheduler.noteCheckOutcome({
        phase: "failed",
        version: null,
        error: "Ed25519 signature verification failed",
      }),
    ).toBeNull();
    expect(
      scheduler.noteCheckOutcome({
        phase: "failed",
        version: "0.2.0",
        error: "Update check timed out for GitHub Releases after 15000ms",
      }),
    ).toBeNull();

    scheduler.stop();
    expect(timers.every((entry) => entry.cleared || entry === retry1)).toBe(true);
  } finally {
    for (const handle of timeouts.keys()) clearTimeout(handle);
    for (const handle of intervals.keys()) clearInterval(handle);
  }
});

test("resolveUpdateCheckTimeoutMs keeps fast 8s mirror failover and gives final fallback 20s", () => {
  expect(DEFAULT_UPDATE_CHECK_TIMEOUT_MS).toBe(8_000);
  expect(DEFAULT_FALLBACK_UPDATE_CHECK_TIMEOUT_MS).toBe(20_000);
  expect(resolveUpdateCheckTimeoutMs(0, 2)).toBe(8_000);
  expect(resolveUpdateCheckTimeoutMs(1, 2)).toBe(20_000);
  expect(resolveUpdateCheckTimeoutMs(0, 1)).toBe(20_000);
  expect(resolveUpdateCheckTimeoutMs(0, 0)).toBe(20_000);
  expect(resolveUpdateCheckTimeoutMs(1, 2, 1_500)).toBe(1_500);
});

test("checkUpdateWithFallback honors explicit timeout and falls back from slow mirror to GitHub Releases", async () => {
  const calls: string[] = [];
  const res = await checkUpdateWithFallback(
    async (opts) => {
      calls.push(opts?.channel ?? "github");
      if (opts?.channel === "mirror") {
        await new Promise((r) => setTimeout(r, 80));
        return null;
      }
      return { version: "0.2.0", canInstall: true };
    },
    {
      sources: [
        { id: "mirror", channel: "mirror", label: "mirror.example.com", url: "https://mirror.example.com/latest.json" },
        { id: "github", label: "GitHub Releases", url: "https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json" },
      ],
      timeoutMs: 25,
    },
  );
  expect(calls).toEqual(["mirror", "github"]);
  expect(res.source.id).toBe("github");
  expect(res.update?.version).toBe("0.2.0");
});

test("shouldReportAppUpdateFailure suppresses silent background transient check timeouts but reports manual, versioned, and non-transient failures", () => {
  expect(isTransientUpdateCheckError("Update check timed out for GitHub Releases after 8000ms")).toBe(true);
  expect(isTransientUpdateCheckError("Ed25519 signature verification failed")).toBe(false);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "Update check timed out for GitHub Releases after 8000ms",
      manual: false,
    }),
  ).toBe(false);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "Update check timed out for GitHub Releases after 20000ms",
      manual: true,
    }),
  ).toBe(true);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "downloading",
      version: "0.1.10081",
      error: "Update check timed out for GitHub Releases after 20000ms",
      manual: false,
    }),
  ).toBe(true);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "Ed25519 signature verification failed",
      manual: false,
    }),
  ).toBe(true);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "AbortError: cancelled by user",
      manual: true,
    }),
  ).toBe(false);
});

test("shouldShowAppUpdateOutcomeProblem shows stale failure only when idle", () => {
  expect(shouldShowAppUpdateOutcomeProblem("idle")).toBe(true);
  expect(shouldShowAppUpdateOutcomeProblem("checking")).toBe(false);
  expect(shouldShowAppUpdateOutcomeProblem("downloading")).toBe(false);
  expect(shouldShowAppUpdateOutcomeProblem("ready")).toBe(false);
  expect(shouldShowAppUpdateOutcomeProblem("installing")).toBe(false);
  expect(shouldShowAppUpdateOutcomeProblem("failed")).toBe(false);
});

test("prepareGeneration rejection fails before ready and relaunch failure clears stale staged state", async () => {
  const phases: AppUpdateState["phase"][] = [];
  let launchCalls = 0;
  let failPrepare = true;
  const controller = createAppUpdateController(
    {
      check: async () => ({ version: "0.1.10168", canInstall: true }),
      download: async () => {},
      prepareGeneration: async (version) => {
        if (failPrepare) {
          throw new Error("no complete downloaded update archive");
        }
        return { generation: `${version}-gen` };
      },
      launchStaged: async (input) => {
        launchCalls += 1;
        if (launchCalls === 1) {
          throw new Error("no complete downloaded update archive");
        }
        expect(input.generation).toBe("0.1.10168");
      },
      quitApp: () => {},
      shouldBackOff: async () => false,
    },
    (next) => phases.push(next.phase),
    { autoRetryCooldownMs: 0 },
  );

  await controller.check({ manual: true });
  expect(phases.includes("ready")).toBe(false);
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toContain("no complete downloaded update archive");

  failPrepare = false;
  await controller.check({ manual: true });
  expect(controller.state().phase).toBe("ready");

  await controller.relaunch();
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toContain("no complete downloaded update archive");
});

test("isTransientUpdateCheckError and shouldReportAppUpdateFailure handle GitHub/CDN HTTP 403 and 429 rate-limit responses", () => {
  const gh403 = "https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json: HTTP 403";
  expect(isTransientUpdateCheckError(gh403)).toBe(true);
  expect(isTransientUpdateCheckError("https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json: HTTP 429")).toBe(true);
  expect(isTransientUpdateCheckError("HTTP/2 500 Internal Server Error")).toBe(true);
  expect(isTransientUpdateCheckError("HTTP 408 Request Timeout")).toBe(true);
  expect(isTransientUpdateCheckError("HTTP 522 Connection Timed Out")).toBe(true);
  expect(isTransientUpdateCheckError("API rate limit exceeded")).toBe(true);
  expect(isTransientUpdateCheckError("Too Many Requests")).toBe(true);
  expect(isTransientUpdateCheckError("https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json: HTTP 404")).toBe(false);
  expect(isTransientUpdateCheckError("Update to 0.1.403 failed: disk full")).toBe(false);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: gh403,
      manual: false,
    }),
  ).toBe(false);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: gh403,
      manual: true,
    }),
  ).toBe(true);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "downloading",
      version: "0.1.10284",
      error: gh403,
      manual: false,
    }),
  ).toBe(true);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json: HTTP 404",
      manual: false,
    }),
  ).toBe(true);
});

test("supportsQuitUpdateHandoff enables voluntary quit-to-install on macOS and Windows desktop only", () => {
  expect(supportsQuitUpdateHandoff("macos")).toBe(true);
  expect(supportsQuitUpdateHandoff("windows")).toBe(true);
  expect(supportsQuitUpdateHandoff("linux")).toBe(false);
  expect(supportsQuitUpdateHandoff("ios")).toBe(false);
  expect(supportsQuitUpdateHandoff("android")).toBe(false);
});

test("createAppUpdateController schedules quit handoff when ready, but skips it during relaunch upgrade", async () => {
  let remoteVersion = "0.1.2";
  let quitCalls = 0;
  let launchedVersion = "";
  const api: AppUpdateApi = {
    check: async () => ({ version: remoteVersion, canInstall: true, notes: null }),
    download: async () => {},
    prepareGeneration: async (version) => ({ generation: version }),
    launchStaged: async (input) => {
      launchedVersion = input.version;
    },
    quitApp: () => {},
    peekLatestVersion: async () => remoteVersion,
    scheduleQuitHandoff: async () => {
      quitCalls += 1;
    },
  };
  const controller = createAppUpdateController(api, () => {});
  await controller.check({ manual: true });
  expect(controller.state().phase).toBe("ready");
  expect(quitCalls).toBe(1);

  remoteVersion = "0.1.3";
  await controller.relaunch();
  expect(launchedVersion).toBe("0.1.3");
  expect(quitCalls).toBe(1);
});

test("isTransientUpdateCheckError and shouldReportAppUpdateFailure treat native update-in-progress contention as transient", () => {
  expect(isTransientUpdateCheckError(new Error("an update operation is already in progress"))).toBe(true);
  expect(isTransientUpdateCheckError("another download of this update is in progress")).toBe(true);
  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "an update operation is already in progress",
      manual: false,
    }),
  ).toBe(false);
  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "an update operation is already in progress",
      manual: true,
    }),
  ).toBe(true);
});

test("checkUpdateWithFallback handles native single-flight lock contention after a slow mirror timeout", async () => {
  const sources = [
    { id: "mirror", channel: "mirror", label: "mirror.example.com", url: "https://mirror.example.com/latest.json" },
    { id: "github", label: "GitHub Releases", url: "https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json" },
  ];
  let active = false;
  const calls: string[] = [];
  const res = await checkUpdateWithFallback(
    async (opts) => {
      if (active) throw new Error("an update operation is already in progress");
      active = true;
      calls.push(opts?.channel ?? "github");
      try {
        if (opts?.channel === "mirror") {
          await new Promise((r) => setTimeout(r, 35));
          throw new Error("network error");
        }
        return { version: "0.2.1", canInstall: true };
      } finally {
        active = false;
      }
    },
    { sources, timeoutMs: 20 },
  );
  expect(res.source.id).toBe("github");
  expect(res.update?.version).toBe("0.2.1");
  expect(calls).toEqual(["mirror", "github"]);

  let hungActive = false;
  let caught: unknown;
  try {
    await checkUpdateWithFallback(
      async () => {
        if (hungActive) throw new Error("an update operation is already in progress");
        hungActive = true;
        try {
          await new Promise((r) => setTimeout(r, 120));
          return null;
        } finally {
          hungActive = false;
        }
      },
      { sources, timeoutMs: 15 },
    );
  } catch (err) {
    caught = err;
  }
  expect(caught instanceof Error ? caught.message : String(caught)).toContain("Update check timed out");
});

test("createSingleFlightUpdateCheck serializes cross-channel calls, deduplicates same-channel calls, and aborts queued waiters without ghost calls", async () => {
  let active = false;
  let maxConcurrent = 0;
  let currentConcurrent = 0;
  const nativeCalls: string[] = [];
  let releaseMirror!: () => void;
  const singleFlight = createSingleFlightUpdateCheck(async (opts) => {
    if (active) throw new Error("an update operation is already in progress");
    active = true;
    currentConcurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
    nativeCalls.push(opts?.channel ?? "github");
    try {
      if (opts?.channel === "mirror") {
        await new Promise<void>((resolve) => {
          releaseMirror = resolve;
        });
        return { version: "0.3.0", canInstall: true };
      }
      return { version: "0.3.1", canInstall: true };
    } finally {
      currentConcurrent -= 1;
      active = false;
    }
  });

  const mirror1 = singleFlight({ channel: "mirror" });
  const mirror2 = singleFlight({ channel: "mirror" });
  const abortedController = new AbortController();
  const abortedFallback = singleFlight({ signal: abortedController.signal });
  abortedController.abort();
  await expect(abortedFallback).rejects.toThrow("Update check aborted");

  const githubAfterMirror = singleFlight({});
  releaseMirror();

  const [r1, r2, r3] = await Promise.all([mirror1, mirror2, githubAfterMirror]);
  expect(r1?.version).toBe("0.3.0");
  expect(r2?.version).toBe("0.3.0");
  expect(r3?.version).toBe("0.3.1");
  expect(maxConcurrent).toBe(1);
  expect(nativeCalls).toEqual(["mirror", "github"]);
  expect(isUpdateOperationInProgressError(new Error("an update operation is already in progress"))).toBe(true);
  expect(isUpdateOperationInProgressError(new Error("network error"))).toBe(false);
});

test("isTransientUpdateCheckError, shouldReportAppUpdateFailure, and scheduler treat localized Windows Winsock os errors as transient", () => {
  const winRefusedZh =
    "https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json: io: 由于目标计算机积极拒绝，无法连接。 (os error 10061)";
  expect(isTransientUpdateCheckError(winRefusedZh)).toBe(true);
  expect(isTransientUpdateCheckError("https://dl.cairne.org/nsh-stable/latest.json: io: 远程主机强迫关闭了一个现有的连接。 (os error 10054)")).toBe(true);
  expect(isTransientUpdateCheckError("https://dl.cairne.org/nsh-stable/latest.json: io: 由于连接方在一段时间后没有正确答复或连接的主机没有反应，连接尝试失败。 (os error 10060)")).toBe(true);
  expect(isTransientUpdateCheckError("io: 您的主机中的软件中止了一个已建立的连接。 (os error 10053)")).toBe(true);
  expect(isTransientUpdateCheckError("io: 套接字操作尝试一个无法连接的主机。 (os error 10065)")).toBe(true);
  expect(isTransientUpdateCheckError("io: 不知道这样的主机。 (os error 11001)")).toBe(true);
  expect(isTransientUpdateCheckError("io: (os error 11002)")).toBe(true);
  expect(isTransientUpdateCheckError("ECONNABORTED")).toBe(true);
  expect(isTransientUpdateCheckError("TLS handshake failed")).toBe(true);
  expect(isTransientUpdateCheckError("proxy connection refused")).toBe(true);
  expect(isTransientUpdateCheckError("unexpected eof while reading response")).toBe(true);
  expect(isTransientUpdateCheckError("Access is denied. (os error 5)")).toBe(false);
  expect(isTransientUpdateCheckError("拒绝访问。 (os error 5)")).toBe(false);
  expect(isTransientUpdateCheckError("The process cannot access the file. (os error 32)")).toBe(false);
  expect(isTransientUpdateCheckError("There is not enough space on the disk. (os error 112)")).toBe(false);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: winRefusedZh,
      manual: false,
    }),
  ).toBe(false);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: winRefusedZh,
      manual: true,
    }),
  ).toBe(true);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "downloading",
      version: "0.1.10621",
      error: winRefusedZh,
      manual: false,
    }),
  ).toBe(true);

  expect(
    shouldReportAppUpdateFailure({
      phase: "failed",
      prevPhase: "checking",
      version: null,
      error: "拒绝访问。 (os error 5)",
      manual: false,
    }),
  ).toBe(true);

  const scheduled: number[] = [];
  const scheduler = createUpdateCheckScheduler({
    intervalMs: 600_000,
    firstCheckMs: 5_000,
    onCheck: () => {},
    setTimeoutFn: (_fn, ms) => {
      scheduled.push(ms ?? 0);
      return setTimeout(() => {}, 60_000);
    },
    clearTimeoutFn: (id) => {
      if (id !== undefined) clearTimeout(id);
    },
    setIntervalFn: (_fn, ms) => setInterval(() => {}, ms ?? 60_000),
    clearIntervalFn: (id) => {
      if (id !== undefined) clearInterval(id);
    },
  });
  expect(scheduler.noteCheckOutcome({ phase: "failed", version: null, error: winRefusedZh })).toBe(15_000);
  expect(scheduled).toEqual([15_000]);
  scheduler.stop();
});
