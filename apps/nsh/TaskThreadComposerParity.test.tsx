import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { setPendingAttachmentsFor, taskAttachmentScope } from "./src/store/app-store/state";

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, result: unknown, at: number) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at } }, at);
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId, runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1_790_000_000_000 + globalSeq * 1000, kind, payload,
});
const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200, body: { records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 },
});
const sse = (): StubResponse => ({
  status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", parts: [], open: true,
});

const TODOS = [
  {
    id: "t1",
    title: "修复登录跳转",
    projectId: "p1",
    section: "working",
    phase: "building",
    seqNum: 12,
    oarSessionId: "oar-t1",
    execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
  },
  {
    id: "t2",
    title: "整理发布说明",
    projectId: "p1",
    section: "needs_input",
    phase: "waiting",
    seqNum: 13,
    oarSessionId: "oar-t2",
    execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m1" },
  },
];

const COORD_MESSAGES = [
  say("m1", "user", "帮我同时推进登录跳转修复和发布说明整理。", 1_790_000_001_000),
  say("m2", "assistant", "主对话保持在线，两个任务已经并行派发。", 1_790_000_002_000),
  made("d1", { id: "t1" }, 1_790_000_003_000),
  made("d2", { id: "t2" }, 1_790_000_004_000),
];

type Route = StubResponse | ((req: StubRequest) => StubResponse);

test("Worker TaskThreadTab isolates scoped attachments, allows attachment-only send, and opens / suggestions", async () => {
  const sentToT1: string[] = [];
  const network: Record<string, Route> = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
        projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
        todos: TODOS,
        machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
        chiefThreads: [{ id: "c1", projectId: "p1", title: "主对话", updatedAt: 1_790_000_000_000 }],
        skills: [{ id: "sk1", name: "release-check", description: "Check release readiness" }],
        mcpConnectors: [],
        providers: [],
      },
    },
    "GET *api/conversations/c1/messages*": { status: 200, body: { messages: COORD_MESSAGES, hasMore: false } },
    "GET *api/oar/sessions/oar-t1/records*": page(
      rec("oar-t1", 1, "turn_started", { turnId: "turn-1" }),
      rec("oar-t1", 2, "assistant_text", { text: "正在检查登录跳转中间件。" }),
      rec("oar-t1", 3, "turn_ended", { turnId: "turn-1", stopReason: "end_turn" }),
    ),
    "GET *api/oar/sessions/oar-t2/records*": page(
      rec("oar-t2", 1, "turn_started", { turnId: "turn-2" }),
      rec("oar-t2", 2, "assistant_text", { text: "等待补充发布说明。" }),
      rec("oar-t2", 3, "turn_ended", { turnId: "turn-2", stopReason: "end_turn" }),
    ),
    "POST *api/oar/sessions/oar-t1/input": (req) => {
      const parsed = JSON.parse(req.body ?? "{}") as { text?: string };
      sentToT1.push(parsed.text ?? "");
      return { status: 200, body: { ok: true } };
    },
    "GET *api/events*": sse(),
    "GET *api/oar/sessions/*/stream*": sse(),
  };

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network,
  });

  await app.waitFor("主对话保持在线，两个任务已经并行派发。");
  await app.press("todo-row-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("task-thread-composer-input");

  setPendingAttachmentsFor("main", [
    { id: "coord-att", fileName: "coord-only.txt", mimeType: "text/plain", sizeBytes: 42, uploading: false, token: "[attachment:coord-att]" },
  ]);
  await app.wait(100);
  expect(app.shows("task-pending-attachments-t1")).toBe(false);

  setPendingAttachmentsFor(taskAttachmentScope("t1"), [
    { id: "t1-att", fileName: "login-bug.png", mimeType: "image/png", sizeBytes: 128, uploading: false, token: "[attachment:t1-att]" },
  ]);
  await app.waitFor("task-pending-attachments-t1");
  expect(app.shows("pending-t1-att")).toBe(true);
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/8022-01-worker-composer-attachments.png").catch(() => undefined);

  await app.press("worker-row-t2");
  await app.waitFor("task-thread-tab-t2");
  expect(app.shows("task-pending-attachments-t2")).toBe(false);
  expect(app.shows("pending-t1-att")).toBe(false);
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("pending-t1-att");
  await app.press("task-thread-send-btn");
  await app.wait(200);
  expect(sentToT1).toEqual(["[attachment:t1-att]"]);
  expect(app.shows("task-pending-attachments-t1")).toBe(false);
  expect(app.shows("pending-coord-att")).toBe(true);

  await app.press("task-thread-composer-input");
  await app.type("task-thread-composer-input", "/");
  await app.waitFor("composer-suggestions");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/8022-02-worker-composer-suggestions.png").catch(() => undefined);
});
