import { expect, test } from "nsh/test";
import type { CairnTodo } from "../../src/api/types";
import { workspaceCheckoutStreamPayload } from "../../../../packages/shared/src/protocol/stream-workspace-checkout";
import { orchestrationSourceRef } from "../../../../packages/shared/src/protocol/todo";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const start = (todo: CairnTodo, records: unknown[] = []) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: [todo],
          prs: [],
          machines: [{ id: "m1", name: "Studio Mac", kind: "local", online: true }],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [],
        },
      },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/records*": {
        status: 200,
        body: { records, checkpoint: null, latestGlobalSeq: records.length, nextBeforeSeq: null },
      },
      "GET *api/oar/sessions/*/events*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        parts: [],
        open: true,
      },
    },
  });

test("TaskBeforeLog and task row show preparing step with elapsed time", async () => {
  const now = Date.now();
  const app = await start({
    id: "t1",
    title: "升级依赖并修复构建",
    projectId: "p1",
    phase: "building",
    section: "working",
    lastRunAt: now - 15_000,
    execution: {
      runtime: "claude",
      modelId: "claude-sonnet-4-5",
      machineId: "m1",
      preparing: { step: "dependencies", since: now - 15_000 },
    },
  });
  await app.waitFor("new-project-btn");
  await app.press("right-toggle-btn");
  await app.waitFor("task-row-t1");
  expect(app.texts().some((t) => t.includes("正在安装依赖"))).toBe(true);
  await app.press("task-row-t1");
  await app.waitFor("task-before-log-state");
  expect(app.texts().some((t) => /正在安装依赖 · 已用 \d+\u00a0秒/.test(t))).toBe(true);
});

test("TaskBeforeLog renders preparing step even when oarSessionId is set and zero records arrived", async () => {
  const now = Date.now();
  const app = await start({
    id: "t1",
    title: "拉取仓库代码",
    projectId: "p1",
    phase: "building",
    section: "working",
    oarSessionId: "oar-t1",
    lastRunAt: now - 12_000,
    execution: {
      runtime: "claude",
      modelId: "claude-sonnet-4-5",
      machineId: "m1",
      preparing: { step: "fetching", since: now - 12_000 },
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("task-before-log-state");
  expect(app.texts().some((t) => /正在拉取代码 · 已用 \d+\u00a0秒/.test(t))).toBe(true);
});

test("TaskBeforeLog stays hidden once stream records arrive", async () => {
  const now = Date.now();
  const app = await start(
    {
      id: "t1",
      title: "拉取仓库代码",
      projectId: "p1",
      phase: "building",
      section: "working",
      oarSessionId: "oar-t1",
      lastRunAt: now - 12_000,
      execution: {
        runtime: "claude",
        modelId: "claude-sonnet-4-5",
        machineId: "m1",
        preparing: { step: "fetching", since: now - 12_000 },
      },
    },
    [
      {
        sessionId: "oar-t1",
        runEpoch: 1,
        oarSeq: 1,
        globalSeq: 1,
        at: now - 1000,
        kind: "assistant",
        payload: { text: "开始排查构建错误。" },
      },
    ],
  );
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("开始排查构建错误。");
  expect(app.shows("task-before-log-state")).toBe(false);
});

test("TaskBeforeLog keeps generic fallback when preparing is absent or null", async () => {
  const app = await start({
    id: "t1",
    title: "无 preparing 字段的任务",
    projectId: "p1",
    phase: "building",
    section: "working",
    lastRunAt: Date.now() - 180_000,
    execution: {
      runtime: "claude",
      modelId: "claude-sonnet-4-5",
      machineId: "m1",
      preparing: null,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("task-before-log-state");
  expect(app.shows("3 分钟前开工，还没有传来第一条记录")).toBe(true);
});

const REQUEST = "滑动窗口会不会让缓存频繁失效？";
const started = (): CairnTodo => ({
  id: "t1",
  title: "滑动窗口与缓存",
  spec: REQUEST,
  sourceRef: orchestrationSourceRef("chief-1"),
  projectId: "p1",
  phase: "building",
  section: "working",
  oarSessionId: "oar-t1",
  lastRunAt: Date.now() - 12_000,
  execution: { runtime: "claude", modelId: "claude-sonnet-4-5", machineId: "m1", preparing: null },
});
const checkout = {
  sessionId: "oar-t1",
  runEpoch: 1,
  oarSeq: 1,
  globalSeq: 1,
  at: Date.now() - 9_000,
  kind: "tool",
  payload: workspaceCheckoutStreamPayload({ status: "ok", branch: "cairn/task-t1", baseBranch: "main", cwd: null, reason: null }),
};

test("a new task shows the request from its first moment, before the runner sent anything", async () => {
  const app = await start(started());
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("task-before-log-state");
  expect(app.shows(REQUEST)).toBe(true);
  expect(app.shows("task-origin-link")).toBe(true);
});

test("the working folder appears under the request, never in its place", async () => {
  const app = await start(started(), [checkout]);
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("cairn/task-t1");
  const shown = app.texts();
  const request = shown.lastIndexOf(REQUEST);
  expect(request).toBeGreaterThan(-1);
  expect(request).toBeLessThan(shown.findIndex((text) => text.includes("cairn/task-t1")));
});

test("a conversation that holds the request draws it once", async () => {
  const { workerRecords } = createRichTimelineFixture({ now: Date.now() });
  const request = "Verify unified ConversationSurface rendering across all rich timeline states.";
  const app = await start({ ...started(), spec: request }, workerRecords.map((record) => ({ ...record, sessionId: "oar-t1" })));
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("ConversationSurface rendered cleanly for Worker mode with rich timeline states.");
  expect(app.texts().filter((text) => text === request).length).toBe(1);
  expect(app.shows("task-before-log-state")).toBe(false);
});
