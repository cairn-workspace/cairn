import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

test("right panel tabs keep visited stateful tabs mounted and unmount closed tabs", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "tok", source: "remote" }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
          todos: [
            { id: "t1", projectId: "p1", title: "标签切换测试任务", phase: "building", section: "working", seqNum: 1 },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/threads/*/design": {
        status: 200,
        body: {
          pages: [
            { fileName: "report.html", kind: "page", current: { id: "v1", attachmentId: "a1", seq: 1 } },
          ],
        },
      },
      "GET *api/todos/*/design": { status: 200, body: { pages: [] } },
      "GET *api/attachments/a1": { status: 200, body: "<html><body><h1>Acceptance Report</h1></body></html>" },
      "GET *api/teams/*/memories": {
        status: 200,
        body: [
          { id: "m1", projectId: null, layer: "core", title: "Tab keep-alive note", content: "WebView cached", updatedAt: Date.now() },
          { id: "m2", projectId: null, layer: "core", title: "Unrelated note", content: "should stay filtered out", updatedAt: Date.now() - 10_000 },
        ],
      },
    },
  });

  await app.waitFor("composer-input");
  await app.keyboard.press("alt+shift+mod+m");
  await app.waitFor("memory-search");
  await app.waitFor("text:Tab keep-alive note");
  await app.waitFor("text:Unrelated note");
  await app.type("memory-search", "WebView");
  await app.waitUntil(() => !app.shows("text:Unrelated note"));
  expect(app.shows("text:Tab keep-alive note")).toBe(true);

  // Switch away to Outputs tab, then back to Memory tab: filter state must stay intact (not remounted).
  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("artifact-v1");
  await app.press("记忆");
  await app.waitFor("memory-search");
  expect(app.shows("text:Tab keep-alive note")).toBe(true);
  expect(app.shows("text:Unrelated note")).toBe(false);

  // Open an HTML preview tab, switch away to Tasks, switch back: webview stays mounted.
  await app.press("成果");
  await app.waitFor("artifact-v1");
  await app.press("artifact-v1");
  await app.waitFor("sandbox-webview");
  await app.press("任务");
  await app.waitFor("tasks-tab");
  expect(app.shows("sandbox-webview")).toBe(false);
  await app.press("report.html");
  await app.waitFor("sandbox-webview");
  expect(app.shows("sandbox-webview")).toBe(true);

  // Closing the preview tab unmounts it completely.
  await app.press("关闭 report.html");
  expect(app.shows("right-pill-output-preview")).toBe(false);
  expect(app.shows("sandbox-webview")).toBe(false);
});

test("revisiting kept-alive right-panel tabs emits zero extra fetches and zero signal warnings", async () => {
  let designHits = 0;
  let memoryHits = 0;
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const line = args.map((item) => String(item)).join(" ");
    if (/signal was written in (?:an effect|a component body)/i.test(line)) warnings.push(line);
    origWarn(...args);
  };
  try {
    const app = await open("../../App.tsx", {
      platform: "macos",
      colorScheme: "light",
      width: 1280,
      height: 820,
      storage: {
        [STORAGE_KEYS.APPEARANCE]: "light",
        [STORAGE_KEYS.ONBOARDING_DONE]: "1",
        [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "tok", source: "remote" }),
      },
      network: {
        "GET *api/bootstrap": {
          status: 200,
          body: {
            teamId: "team-demo",
            user: { id: "u1", name: "Alex Chen", locale: "zh" },
            projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
            todos: [
              { id: "t1", projectId: "p1", title: "快速切换测试任务", phase: "building", section: "working", seqNum: 1 },
            ],
            machines: [],
            chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
            coordinatorChief: { threadId: "chief-1" },
          },
        },
        "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
        "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
        "GET *api/threads/*/design": () => {
          designHits += 1;
          return {
            status: 200,
            body: {
              pages: [
                { fileName: "report.html", kind: "page", current: { id: "v1", attachmentId: "a1", seq: 1 } },
              ],
            },
          };
        },
        "GET *api/todos/*/design": { status: 200, body: { pages: [] } },
        "GET *api/attachments/a1": { status: 200, body: "<html><body><h1>Acceptance Report</h1></body></html>" },
        "GET *api/teams/*/memories": () => {
          memoryHits += 1;
          return {
            status: 200,
            body: [
              { id: "m1", projectId: null, layer: "core", title: "Cached note", content: "Instant", updatedAt: Date.now() },
            ],
          };
        },
      },
    });

    await app.waitFor("composer-input");
    await app.keyboard.press("alt+shift+mod+o");
    await app.waitFor("artifact-v1");
    await app.keyboard.press("alt+shift+mod+m");
    await app.waitFor("text:Cached note");
    await app.press("成果");
    await app.press("artifact-v1");
    await app.waitFor("sandbox-webview");

    const designAfterFirstLoad = designHits;
    const memoryAfterFirstLoad = memoryHits;
    expect(designAfterFirstLoad).toBeGreaterThanOrEqual(1);
    expect(memoryAfterFirstLoad).toBeGreaterThanOrEqual(1);

    // Burst 12 rapid switches across visited tabs.
    const labels = ["任务", "成果", "记忆", "report.html"];
    for (let i = 0; i < 12; i += 1) {
      await app.press(labels[i % labels.length]!);
    }

    expect(designHits).toBe(designAfterFirstLoad);
    expect(memoryHits).toBe(memoryAfterFirstLoad);
    expect(warnings).toEqual([]);
  } finally {
    console.warn = origWarn;
  }
});
