import { expect, test } from "nsh/test";
import {
  createAppUpdateController,
  fetchAllChannelReleases,
  fetchReleaseNotesBundleForVersion,
  formatReleaseNoteItemMarkdown,
  IDLE_APP_UPDATE,
  parseReleaseMeta,
  parseReleaseNotesLines,
  parseStructuredReleaseNotes,
  RELEASE_CANARY_URL,
  RELEASE_PREVIEW_URL,
  RELEASE_STABLE_URL,
  RELEASES_API_URL,
  releasePageUrlForChannel,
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
  expect(resolveReleaseChannelLabel("https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json")).toBe("Preview");
  expect(resolveReleasePageUrl("https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json")).toBe(RELEASE_PREVIEW_URL);
  expect(resolveReleaseChannelLabel(null)).toBe("Preview");
  expect(resolveReleasePageUrl(undefined)).toBe(RELEASE_PREVIEW_URL);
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

test("fetchAllChannelReleases classifies preview, canary, and stable releases and ignores drafts/artifacts", async () => {
  const fetcher = async () =>
    new Response(
      JSON.stringify([
        {
          tag_name: "nsh-preview",
          name: "Cairn Native preview (0.1.9410)",
          prerelease: true,
          draft: false,
          published_at: "2026-12-22T18:18:30Z",
          body: "# Cairn Preview 0.1.9410\n\n### New\n- preview feature (#10)",
          html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview",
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
          tag_name: "v1.0.0",
          name: "Cairn 1.0.0",
          prerelease: false,
          draft: false,
          published_at: "2026-12-25T00:00:00Z",
          body: "### Highlights\n- first stable release",
          html_url: "https://github.com/cairn-workspace/cairn/releases/tag/v1.0.0",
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
  expect(res.releases.preview.map((r) => r.version)).toEqual(["0.1.9410"]);
  expect(res.releases.canary.map((r) => r.version)).toEqual(["0.1.9414"]);
  expect(res.releases.stable.map((r) => r.version)).toEqual(["1.0.0"]);
  expect(releasePageUrlForChannel("preview")).toBe(RELEASE_PREVIEW_URL);
  expect(releasePageUrlForChannel("canary")).toBe(RELEASE_CANARY_URL);
  expect(releasePageUrlForChannel("stable")).toBe(RELEASE_STABLE_URL);
});

test("fetchAllChannelReleases falls back to local updatedMeta or latest.json when GitHub API fails", async () => {
  const failingLocal = async () => new Response("rate limited", { status: 403 });
  const localRes = await fetchAllChannelReleases(failingLocal as typeof fetch, {
    channel: "preview",
    version: "0.1.9400",
    notes: "### Fixed\n- offline note",
  });
  expect(localRes.usedFallback).toBe(true);
  expect(localRes.releases.preview[0]?.version).toBe("0.1.9400");
  expect(localRes.releases.preview[0]?.notes).toContain("offline note");
  expect(localRes.releases.stable).toEqual([]);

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
  const manifestUrl = "https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json";
  const fetcher = async (input: string | URL) => {
    const url = String(input);
    if (url === RELEASES_API_URL) {
      return new Response(
        JSON.stringify([
          {
            tag_name: "nsh-preview",
            name: "Cairn Native preview (0.1.9430)",
            prerelease: true,
            draft: false,
            published_at: "2026-12-25T00:00:00Z",
            body: "# Cairn Preview 0.1.9430\n\n### New\n- Bilingual release notes (#6886)",
            html_url: "https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview",
          },
        ]),
        { status: 200 },
      );
    }
    if (url === manifestUrl) {
      return new Response(
        JSON.stringify({
          version: "0.1.9430",
          notes: "# Cairn Preview 0.1.9430\n\n### New\n- Bilingual release notes (#6886)",
          notesZh: "# Cairn Preview 0.1.9430\n\n### New\n- 双语更新日志 (#6886)",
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
    channel: "preview",
    manifestUrls: [manifestUrl],
  });
  expect(releases.usedFallback).toBe(false);
  expect(releases.releases.preview[0]?.notes).toContain("Bilingual release notes");
  expect(releases.releases.preview[0]?.notesZh).toContain("双语更新日志");
});
