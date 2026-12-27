import { expect, test } from "nsh/test";
import { openChinese as open } from "../test/open-app";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { FEATURES } from "./map";
import { visit } from "./walk";
import { NETWORK, SIGNED_IN } from "./world";

const task = FEATURES.find((feature) => feature.id === "task")!;
const design = (pages: [string, string][]) => ({
  "GET *api/todos/t-merge/design": {
    status: 200,
    body: { pages: pages.map(([id, fileName]) => ({ fileName, kind: "page", current: { id: `v-${id}`, attachmentId: id, seq: 1 } })) },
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
      ].map(([kind, payload], n) => ({ sessionId: "oar-t-merge", runEpoch: 1, oarSeq: n + 1, globalSeq: n + 1, at: "2026-12-25T09:00:00.000Z", kind, payload })),
      summary: {},
      latestGlobalSeq: 3,
    },
  },
});

test("a page no reply shows is a card at the end of the task", async () => {
  const app = await visit(task);
  await app.waitFor("page-card-page-1");
  expect(app.count("page-card-page-1")).toBe(1);
});

test("a page a reply shows is not repeated at the end", async () => {
  const app = await visit(task, { network: { ...design([["page-1", "修复说明.html"]]), ...replied("做好了：\n\n![修复说明.html](attachment:t/page-1.html)") } });
  await app.waitFor("page-card-page-1");
  expect(app.count("page-card-page-1")).toBe(1);
  expect(app.shows("task-pages")).toBe(false);
});

test("several pages are file cards", async () => {
  const app = await visit(task, { network: design([["a", "方案一.html"], ["b", "方案二.html"]]) });
  await app.waitFor("reply-file-a");
  expect(app.shows("reply-file-b")).toBe(true);
  expect(app.shows("page-card-a")).toBe(false);
});

test("a task opened in the middle shows its page while the outputs tab is closed", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { ...SIGNED_IN, [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: "https://cairn.test", hostUrl: "https://cairn.test", data: (NETWORK as any)["GET *api/bootstrap"].body }), [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view: { kind: "worker", todoId: "t-merge" } }) },
    network: { ...NETWORK, ...design([["page-1", "修复说明.html"]]) },
  });
  await app.waitFor("oar-work-group");
  await app.waitFor("page-card-page-1");
});
