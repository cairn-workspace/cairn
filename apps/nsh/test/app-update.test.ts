import { getLocale, setLocale } from "../src/i18n";
import { expect, test } from "nsh/test";
import {
  CANARY_UPDATE_CHECK_INTERVAL_MS,
  compareUpdateVersions,
  createAppUpdateController,
  checkUpdateWithFallback,
  DEFAULT_FALLBACK_UPDATE_CHECK_TIMEOUT_MS,
  DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
  isTransientUpdateCheckError,
  resolveUpdateCheckTimeoutMs,
  shouldReportAppUpdateFailure,
  fetchAllChannelReleases,
  fetchLatestManifestVersion,
  fetchReleaseNotesBundleForVersion,
  formatReleaseNoteItemMarkdown,
  IDLE_APP_UPDATE,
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
  const calls = { check: 0, download: 0, restart: 0, quit: 0 };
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
    installAndRestart: async () => {
      calls.restart += 1;
    },
    installOnQuit: async () => {
      calls.quit += 1;
    },
    ...over,
  };
  const states: AppUpdateState[] = [];
  const controller = createAppUpdateController(api, (state) => states.push(state));
  return { calls, states, controller };
}

test("a found update downloads and is set to install at quit, without being asked", async () => {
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
  expect(calls.restart).toBe(0);
  expect(calls.quit).toBe(1);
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

test("cancelling a download goes back to idle and never installs", async () => {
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
  expect(calls.restart).toBe(0);
  expect(calls.quit).toBe(0);
});

test("a failed download reports the error and never installs", async () => {
  const { controller, calls } = harness({
    download: async () => {
      throw new Error("网络断了");
    },
  });
  await controller.check();
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toBe("网络断了");
  expect(calls.restart).toBe(0);
  expect(calls.quit).toBe(0);
});

test("relaunch only acts once the update is ready", async () => {
  const { controller, calls } = harness();
  await controller.relaunch();
  expect(calls.restart).toBe(0);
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
  expect(calls.quit).toBe(2);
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

test("relaunch installs and restarts once ready", async () => {
  const { controller, calls } = harness();
  await controller.check();
  await controller.relaunch();
  expect(calls.restart).toBe(1);
  expect(controller.state().phase).toBe("installing");
});

test("an update that cannot be put in place reports why", async () => {
  const { controller } = harness({
    installOnQuit: async () => {
      throw new Error("移不动应用");
    },
  });
  await controller.check();
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toBe("移不动应用");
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

  const manifestFetcher = async (input: string | URL) => {
    const url = String(input);
    if (url === RELEASES_API_URL) return new Response("error", { status: 500 });
    return new Response(JSON.stringify({ version: "0.1.9401", notes: "### New\n- manifest fallback" }), { status: 200 });
  };
  const manifestRes = await fetchAllChannelReleases(manifestFetcher as unknown as typeof fetch, {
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
    installAndRestart: async () => {
      calls.restart += 1;
      installed.push(controller.state().version ?? "");
    },
  });

  await controller.check();
  expect(controller.state().version).toBe("0.1.9663");
  expect(downloaded).toEqual(["0.1.9663"]);

  remote = "0.1.9665";
  await controller.relaunch();
  expect(downloaded).toEqual(["0.1.9663", "0.1.9665"]);
  expect(installed).toEqual(["0.1.9665"]);
  expect(calls.restart).toBe(1);
  expect(calls.quit).toBe(2);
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
    const calls = { check: 0, download: 0, restart: 0, quit: 0 };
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
        installOnQuit: async () => {
          calls.quit += 1;
        },
        installAndRestart: async () => {
          calls.restart += 1;
          installed.push(controller.state().version ?? "");
        },
      },
      () => {},
      { relaunchRecheckTimeoutMs: 25 },
    );
    await controller.check();
    await controller.relaunch();
    expect({ name: item.name, check: calls.check }).toEqual({ name: item.name, check: 1 });
    expect({ name: item.name, download: calls.download }).toEqual({ name: item.name, download: 1 });
    expect({ name: item.name, restart: calls.restart }).toEqual({ name: item.name, restart: 1 });
    expect({ name: item.name, installed }).toEqual({ name: item.name, installed: ["0.1.9663"] });
  }
});

test("relaunch handles cancel and download failure for the newer version without installing", async () => {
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
      installOnQuit: async () => {},
      installAndRestart: async () => {
        restarted += 1;
      },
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
      installOnQuit: async () => {},
      installAndRestart: async () => {
        failRestart += 1;
      },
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
    installAndRestart: async () => {
      installed.push(controller.state().version ?? "");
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
      installOnQuit: async () => {},
      installAndRestart: async () => {
        installed.push(checked);
      },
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
        installOnQuit: async () => {
          acquireLock();
          try {
            if (nshArchive === 0) throw new Error(`installOnQuit without archive seed=${seed}`);
          } finally {
            releaseLock();
          }
        },
        installAndRestart: async () => {
          acquireLock();
          try {
            if (nshArchive === 0) throw new Error(`installAndRestart without archive seed=${seed}`);
            const installedNum = nshArchive;
            if (online && !staleMirror && installedNum < remote) {
              throw new Error(`stale install ${installedNum} < ${remote} at seed=${seed}`);
            }
          } finally {
            releaseLock();
          }
        },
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

test("isWindowsFileLockError identifies Windows sharing/access lock failures only", async () => {
  const mod = await import("../src/lib/app-update");
  expect(mod.isWindowsFileLockError(new Error("The process cannot access the file because it is being used by another process (os error 32)"))).toBe(true);
  expect(mod.isWindowsFileLockError(new Error("Access is denied (os error 5)"))).toBe(true);
  expect(mod.isWindowsFileLockError(new Error("EBUSY: resource busy or locked"))).toBe(true);
  expect(mod.isWindowsFileLockError(new Error("ed25519 signature verification failed"))).toBe(false);
  expect(mod.isWindowsFileLockError(new Error("network timeout"))).toBe(false);
});

test("runInstallAndRestartWithRetry retries Windows file-lock errors and tolerates prepare failures", async () => {
  const mod = await import("../src/lib/app-update");
  let prepares = 0;
  let installs = 0;
  await mod.runInstallAndRestartWithRetry({
    prepareInstall: async () => {
      prepares += 1;
      if (prepares === 1) throw new Error("local host already stopped");
    },
    installAndRestart: async () => {
      installs += 1;
      if (installs < 3) throw new Error("os error 32: file is being used by another process");
    },
    maxAttempts: 3,
    retryDelayMs: 5,
    prepareTimeoutMs: 50,
  });
  expect(prepares).toBe(3);
  expect(installs).toBe(3);

  let nonLockAttempts = 0;
  await expect(
    mod.runInstallAndRestartWithRetry({
      prepareInstall: async () => new Promise(() => {}),
      installAndRestart: async () => {
        nonLockAttempts += 1;
        throw new Error("ed25519 signature verification failed");
      },
      maxAttempts: 3,
      retryDelayMs: 5,
      prepareTimeoutMs: 20,
    }),
  ).rejects.toThrow("signature verification failed");
  expect(nonLockAttempts).toBe(1);
});

test("relaunch watchdog recovers from silent non-exit after installAndRestart resolves", async () => {
  const previousLocale = getLocale();
  try {
    setLocale("en-US");
    const states: AppUpdateState[] = [];
    const controller = createAppUpdateController(
      {
        check: async () => ({ version: "1.3.0", notes: "fix", canInstall: true }),
        download: async (onProgress) => onProgress({ received: 10, total: 10 }),
        installOnQuit: async () => {},
        installAndRestart: async () => {},
      },
      (next) => states.push(next),
      { relaunchWatchdogMs: 30 },
    );
    await controller.check();
    await controller.relaunch();
    expect(controller.state().phase).toBe("installing");
    await new Promise((r) => setTimeout(r, 80));
    expect(controller.state().phase).toBe("failed");
    expect(controller.state().error).toBe(
      "App did not restart after install; please retry or restart Cairn manually.",
    );
    await controller.check();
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

test("background staging retries Windows access-denied (os error 5) locks and reaches ready", async () => {
  let attempts = 0;
  const states: AppUpdateState[] = [];
  const controller = createAppUpdateController(
    {
      check: async () => ({ version: "1.2.0", notes: "fix", canInstall: true }),
      download: async (onProgress) => onProgress({ received: 10, total: 10 }),
      installOnQuit: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("拒绝访问。 (os error 5)");
      },
      installAndRestart: async () => {},
    },
    (next) => states.push(next),
    { stageRetryMaxAttempts: 3, stageRetryDelayMs: 1 },
  );
  await controller.check();
  expect(attempts).toBe(3);
  expect(controller.state().phase).toBe("ready");
  expect(controller.state().version).toBe("1.2.0");
  expect(states.some((s) => s.phase === "failed")).toBe(false);
});

test("runInstallOnQuitWithRetry retries only lock errors and leaves prior staged sibling intact", async () => {
  const mod = await import("../src/lib/app-update");
  const staged = new Set<string>();
  staged.add("1.2.0");

  let siblingAttempts = 0;
  await mod.runInstallOnQuitWithRetry({
    installOnQuit: async () => {
      siblingAttempts += 1;
      if (siblingAttempts <= 2) throw new Error("Access is denied. (os error 5)");
      staged.add("1.3.0");
    },
    maxAttempts: 3,
    retryDelayMs: 1,
  });
  expect(siblingAttempts).toBe(3);
  expect(staged.has("1.2.0")).toBe(true);
  expect(staged.has("1.3.0")).toBe(true);

  let nonLockAttempts = 0;
  await expect(
    mod.runInstallOnQuitWithRetry({
      installOnQuit: async () => {
        nonLockAttempts += 1;
        throw new Error("ed25519 signature verification failed");
      },
      maxAttempts: 4,
      retryDelayMs: 1,
    }),
  ).rejects.toThrow("signature verification failed");
  expect(nonLockAttempts).toBe(1);

  let lockAttempts = 0;
  await expect(
    mod.runInstallOnQuitWithRetry({
      installOnQuit: async () => {
        lockAttempts += 1;
        throw new Error("EBUSY: resource busy or locked");
      },
      maxAttempts: 3,
      retryDelayMs: 1,
    }),
  ).rejects.toThrow(/EBUSY/);
  expect(lockAttempts).toBe(3);
});

test("deterministic seeded interleaving of transient locks and staging retries stays consistent", async () => {
  const { runInstallOnQuitWithRetry, runInstallAndRestartWithRetry } = await import("../src/lib/app-update");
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
    let transientLocks = 0;
    let priorReady = 0;
    let nextVersion = 0;
    const attempts = new Map<string, number>();

    for (let step = 0; step < 40; step += 1) {
      const action = rng();
      if (action < 0.4) {
        nextVersion += 1;
        const target = nextVersion;
        const chance = rng();
        transientLocks = chance < 0.35 ? 1 + Math.floor(rng() * 2) : 0;
        try {
          await runInstallOnQuitWithRetry({
            installOnQuit: async () => {
              attempts.set(`s${target}`, (attempts.get(`s${target}`) ?? 0) + 1);
              if (transientLocks > 0) {
                transientLocks -= 1;
                throw new Error("拒绝访问。 (os error 5)");
              }
              priorReady = target;
            },
            maxAttempts: 3,
            retryDelayMs: 0,
          });
        } catch (err) {
          expect(String(err)).toContain("os error 5");
          expect(transientLocks).toBe(0);
        }
      } else if (action < 0.75 && priorReady > 0) {
        const target = priorReady;
        transientLocks = rng() < 0.4 ? 1 + Math.floor(rng() * 2) : 0;
        try {
          await runInstallAndRestartWithRetry({
            installAndRestart: async () => {
              attempts.set(`r${target}`, (attempts.get(`r${target}`) ?? 0) + 1);
              if (transientLocks > 0) {
                transientLocks -= 1;
                throw new Error("os error 32: being used by another process");
              }
            },
            maxAttempts: 3,
            retryDelayMs: 0,
          });
          expect(transientLocks).toBe(0);
        } catch (err) {
          expect(String(err)).toContain("os error 32");
          expect(transientLocks).toBe(0);
        }
      } else {
        transientLocks = 0;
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
