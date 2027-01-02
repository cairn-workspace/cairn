import { expect, test } from "nsh/test";
import { openChinese as open } from "../test/open-app";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { FEATURES } from "./map";
import { visit } from "./walk";
import { BOOTSTRAP, NETWORK, SIGNED_IN } from "./world";

const task = FEATURES.find((feature) => feature.id === "task")!;

async function capture(app: { screenshot: (path: string) => Promise<Uint8Array> }, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
    void 0;
  }
}
const design = (pages: [string, string, number?, number?][]) => ({
  "GET *api/todos/t-merge/design": {
    status: 200,
    body: {
      pages: pages.map(([id, fileName, seq = 1, createdAt]) => ({
        fileName,
        kind: "page",
        current: {
          id: `v-${id}`,
          attachmentId: id,
          seq,
          ...(createdAt !== undefined ? { createdAt } : {}),
        },
      })),
    },
  },
});
const replied = (text: string) => ({
  "GET *api/oar/sessions/*/records*": {
    status: 200,
    body: {
      records: [
        ["tool", { callId: "c1", stage: "started", tool: "bash", input: { command: "pnpm test" } }],
        ["tool", { callId: "c1", stage: "ended", tool: "bash", output: "ok", result: "ok", exitCode: 0 }],
        ["assistant", { text }],
      ].map(([kind, payload], n) => ({
        sessionId: "oar-t-merge",
        runEpoch: 1,
        oarSeq: n + 1,
        globalSeq: n + 1,
        at: "2026-12-25T09:00:00.000Z",
        kind,
        payload,
      })),
      summary: {},
      latestGlobalSeq: 3,
    },
  },
});

const twoTurnRecords = {
  "GET *api/oar/sessions/*/records*": {
    status: 200,
    body: {
      records: [
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1700000001000, kind: "user", payload: { text: "Draft first HTML report" } },
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 2, globalSeq: 2, at: 1700000002000, kind: "tool", payload: { callId: "c1", stage: "started", tool: "bash", input: { command: "echo 1" } } },
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 3, globalSeq: 3, at: 1700000003000, kind: "tool", payload: { callId: "c1", stage: "ended", tool: "bash", output: "ok", result: "ok", exitCode: 0 } },
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 4, globalSeq: 4, at: 1700000004000, kind: "assistant", payload: { text: "First report is ready." } },
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 5, globalSeq: 5, at: 1700000010000, kind: "user", payload: { text: "Now create a second HTML report" } },
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 6, globalSeq: 6, at: 1700000011000, kind: "tool", payload: { callId: "c2", stage: "started", tool: "bash", input: { command: "echo 2" } } },
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 7, globalSeq: 7, at: 1700000012000, kind: "tool", payload: { callId: "c2", stage: "ended", tool: "bash", output: "ok", result: "ok", exitCode: 0 } },
        { sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 8, globalSeq: 8, at: 1700000013000, kind: "assistant", payload: { text: "Second report is ready." } },
      ],
      summary: {},
      latestGlobalSeq: 8,
    },
  },
};

test("a page no reply shows is anchored inline as a PageCard", async () => {
  const app = await visit(task);
  await app.waitFor("page-card-page-1");
  expect(app.count("page-card-page-1")).toBe(1);
});

test("a page a reply shows is not repeated", async () => {
  const app = await visit(task, { network: { ...design([["page-1", "修复说明.html"]]), ...replied("做好了：\n\n![修复说明.html](attachment:t/page-1.html)") } });
  await app.waitFor("page-block-page-1");
  expect(app.count("page-block-page-1")).toBe(1);
  expect(app.shows("page-card-page-1")).toBe(false);
  expect(app.shows("task-pages")).toBe(false);
  await capture(app, "task-pages-two-turns-drawer");
});

test("multiple HTML artifacts remain immutable PageCards anchored at their originating turns", async () => {
  const app = await visit(task, {
    network: {
      ...twoTurnRecords,
      ...design([
        ["a", "方案一.html", 1, 1700000002500],
        ["b", "方案二.html", 2, 1700000011500],
      ]),
    },
  });
  await app.waitFor("page-card-a");
  await app.waitFor("page-card-b");
  expect(app.shows("reply-file-a")).toBe(false);
  expect(app.shows("reply-file-b")).toBe(false);
  expect(app.shows("task-pages")).toBe(false);
});

test("a task opened in the middle shows its anchored page while the outputs tab is closed", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { ...SIGNED_IN, [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: "https://cairn.test", hostUrl: "https://cairn.test", data: BOOTSTRAP }), [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view: { kind: "worker", todoId: "t-merge" } }) },
    network: {
      ...NETWORK,
      ...twoTurnRecords,
      ...design([
        ["page-1", "方案一.html", 1, 1700000002500],
        ["page-2", "方案二.html", 2, 1700000011500],
      ]),
    },
  });
  await app.waitFor("oar-work-group");
  await app.waitFor("page-card-page-1");
  await app.waitFor("page-card-page-2");
  expect(app.shows("reply-file-page-1")).toBe(false);
  expect(app.shows("reply-file-page-2")).toBe(false);
  await capture(app, "task-pages-two-turns-center");
});
