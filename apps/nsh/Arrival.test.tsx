import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { SHORTCUT_GROUPS } from "./src/components/ShortcutsSheet";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

type Route = StubResponse | ((req: StubRequest) => StubResponse);

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const parseBody = (req: StubRequest): Record<string, unknown> => {
  try {
    return JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
  } catch {
    return {};
  }
};

const baseBoot = (overrides: Record<string, unknown> = {}) => ({
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  machines: [{ id: "m1", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
  todos: [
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
  ],
  chiefThreads: [{ id: "coord-1", projectId: null, activeRun: { phase: "chief" }, pending: [] }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
  ...overrides,
});

const startApp = (network: Record<string, Route>, bootOverrides: Record<string, unknown> = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: baseBoot(bootOverrides) },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/conversations/*/stream*": sse(),
      "GET *api/conversations/*/messages*": {
        status: 200,
        body: {
          messages: [{ id: "m1", role: "user", content: "先分析一下现状", createdAt: 1_790_000_001_000 }],
          activeRun: { phase: "chief" },
        },
      },
      "GET *api/oar/sessions/*/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
      "GET *api/oar/sessions/*/stream*": sse(),
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1": {
        status: 200,
        body: { session: { id: "oar-t1", runtime: "claude", status: "running", queuedInputs: [] } },
      },
      ...network,
    } as never,
  });

test("ShortcutsSheet lists Enter to interrupt and Cmd+Enter to queue", () => {
  const group = SHORTCUT_GROUPS.find((g) => g.title === "对话与模型");
  expect(group).toBeDefined();
  const enterItem = group?.items.find((i) => i.keys.length === 1 && i.keys[0] === "↵");
  const modEnterItem = group?.items.find((i) => i.keys.join("+") === "⌘+↵");
  expect(enterItem).toBeDefined();
  expect(modEnterItem).toBeDefined();
});

test("Coordinator composer sends arrival interrupt on Enter and arrival queue on Cmd+Enter while running", async () => {
  const sent: Record<string, unknown>[] = [];
  const app = await startApp({
    "POST *api/conversations/coord-1/messages": (req) => {
      const body = parseBody(req);
      sent.push(body);
      return {
        status: 201,
        body: {
          message: { id: `m-${sent.length}`, role: "user", content: body.content, createdAt: Date.now() },
          thread: {
            id: "coord-1",
            activeRun: { phase: "chief" },
            pending: body.arrival === "queue" ? [{ messageId: `m-${sent.length}`, state: "queued" }] : [],
          },
        },
      };
    },
  });

  await app.waitFor("composer-input");
  await app.waitFor("composer-arrival-hint");
  expect(app.texts()).toContain("↵ 插队 · ⌘↵ 排队");
  await app.type("composer-input", "先停一下改用方案二");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]?.arrival).toBe("interrupt");

  await app.type("composer-input", "写完再补充测试");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => sent.length === 2);
  expect(sent[1]?.arrival).toBe("queue");
});

test("Coordinator queued message shows send now and withdraw actions and calls the server routes", async () => {
  const steered: string[] = [];
  const withdrawn: string[] = [];
  const app = await startApp(
    {
      "GET *api/conversations/*/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m1", role: "user", content: "先分析一下现状", createdAt: 1_790_000_001_000 },
            { id: "m-q1", role: "user", content: "第一条排队消息", createdAt: 1_790_000_002_000 },
            { id: "m-q2", role: "user", content: "第二条排队消息", createdAt: 1_790_000_003_000 },
          ],
          activeRun: { phase: "chief" },
        },
      },
      "POST *api/teams/team-demo/chief/threads/coord-1/messages/m-q1/steer": () => {
        steered.push("m-q1");
        return { status: 200, body: { ok: true } };
      },
      "DELETE *api/teams/team-demo/chief/threads/coord-1/messages/m-q2": () => {
        withdrawn.push("m-q2");
        return { status: 200, body: { ok: true } };
      },
    },
    {
      chiefThreads: [
        {
          id: "coord-1",
          projectId: null,
          activeRun: { phase: "chief" },
          pending: [
            { messageId: "m-q1", state: "queued" },
            { messageId: "m-q2", state: "queued" },
          ],
        },
      ],
    },
  );

  await app.waitFor("queued-send-now-m-q1");
  await app.waitFor("queued-withdraw-m-q2");

  await app.press("queued-send-now-m-q1");
  await app.waitUntil(() => steered.includes("m-q1"));

  await app.press("queued-withdraw-m-q2");
  await app.waitUntil(() => withdrawn.includes("m-q2"));
});

test("Task composer sends arrival steer on Enter, arrival queue on Cmd+Enter, and supports send now (interrupt) and withdraw", async () => {
  const inputs: Record<string, unknown>[] = [];
  const withdrawn: string[] = [];
  let queuedInputs: { clientMessageId: string; text: string; at: number }[] = [];

  const app = await startApp({
    "GET *api/oar/sessions/oar-t1": () => ({
      status: 200,
      body: { session: { id: "oar-t1", runtime: "claude", status: "running", queuedInputs } },
    }),
    "POST *api/oar/sessions/oar-t1/input": (req) => {
      const body = parseBody(req);
      inputs.push(body);
      if (body.arrival === "queue") {
        queuedInputs = [
          ...queuedInputs,
          { clientMessageId: String(body.clientMessageId), text: String(body.text), at: Date.now() },
        ];
        return { status: 200, body: { ok: true, queued: true } };
      }
      queuedInputs = queuedInputs.filter((q) => q.clientMessageId !== body.clientMessageId);
      return { status: 200, body: { ok: true } };
    },
    "DELETE *api/oar/sessions/oar-t1/input/*": (req) => {
      const id = req.url.split("/").pop() ?? "";
      withdrawn.push(id);
      queuedInputs = queuedInputs.filter((q) => q.clientMessageId !== id);
      return { status: 200, body: { ok: true } };
    },
  });

  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-composer-input");
  await app.waitFor("composer-arrival-hint");
  expect(app.texts()).toContain("↵ 本步后切入 · ⌘↵ 排队");

  await app.type("task-thread-composer-input", "顺便抽个 helper");
  await app.keyboard.press("enter");
  await app.waitUntil(() => inputs.length === 1);
  expect(inputs[0]?.arrival).toBe("steer");

  await app.type("task-thread-composer-input", "等当前步骤完再跑单测");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => inputs.length === 2);
  expect(inputs[1]?.arrival).toBe("queue");
  const queuedCid = String(inputs[1]?.clientMessageId);

  await app.waitFor(`queued-send-now-${queuedCid}`);
  await app.press(`queued-send-now-${queuedCid}`);
  await app.waitUntil(() => inputs.length === 3);
  expect(inputs[2]?.clientMessageId).toBe(queuedCid);
  expect(inputs[2]?.arrival).toBe("interrupt");

  await app.type("task-thread-composer-input", "这条准备撤回");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => inputs.length === 4);
  const withdrawCid = String(inputs[3]?.clientMessageId);

  await app.waitFor(`queued-withdraw-${withdrawCid}`);
  await app.press(`queued-withdraw-${withdrawCid}`);
  await app.waitUntil(() => withdrawn.includes(withdrawCid));
});
