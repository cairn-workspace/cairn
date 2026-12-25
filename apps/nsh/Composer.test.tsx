import { expect, type StubRequest, type StubResponse, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const say = (id: string, role: string, content: unknown, at: number, clientMessageId?: string) => ({ id, role, content, createdAt: at, clientMessageId });
const RECORDS = {
  records: [
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1, kind: "assistant", payload: { text: "任务正在进行。" } },
  ],
  summary: {},
  latestGlobalSeq: 1,
};

async function start(size: { width?: number; running?: boolean; reply?: string; prelude?: ReturnType<typeof say>[] } = {}) {
  const running = size.running ?? true;
  let talk = [...(size.prelude ?? [say("u1", "user", "先看看付款页", 1)]), say("a1", "assistant", size.reply ?? "正在看。", 2)];
  let pending: { messageId: string; state: string }[] = [];
  let queuedInputs: { clientMessageId: string; text: string; at: number }[] = [];
  const calls: { what: string; body: Record<string, unknown> }[] = [];
  const note = (what: string, req: StubRequest) => {
    const body = JSON.parse(req.body || "{}") as Record<string, unknown>;
    calls.push({ what, body });
    return body;
  };
  const app = await open("./App.tsx", {
    platform: "macos",
    width: size.width ?? 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    modules: { "cairn/native": { "Microphone.present": true, "Microphone.allowed": true, "Microphone.listen": true, "Microphone.take": new Uint8Array(3200), "Microphone.level": 0.5, "Microphone.rest": null } },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [{ id: "t1", projectId: "p1", title: "修复登录", phase: "building", section: "working", oarSessionId: "oar-t1", execution: { runtime: "claude", machineId: "m1" } }],
          machines: [{ id: "m1", name: "Studio", kind: "local", online: true, capabilities: { transcribe: { supported: true, available: true, models: [] } } }],
          chiefThreads: [{ id: "c1", title: "Coordinator", pending }],
          coordinatorChief: { threadId: "c1", chief: {} },
        },
      }),
      "GET *api/conversations/*": () => ({ status: 200, body: { messages: talk, activeRun: running ? { phase: "chief" } : null } }),
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1/records*": { status: 200, body: RECORDS },
      "GET *api/oar/sessions/oar-t1/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true } as StubResponse,
      "GET *api/oar/sessions/oar-t1": () => ({ status: 200, body: { session: { id: "oar-t1", runtime: "claude", status: "active", machineId: "m1", queuedInputs } } }),
      "POST *api/oar/sessions/oar-t1/input": (req) => {
        const body = note("task send", req);
        const id = String(body.clientMessageId);
        queuedInputs = queuedInputs.filter((input) => input.clientMessageId !== id);
        if (body.arrival === "queue") queuedInputs = [...queuedInputs, { clientMessageId: id, text: String(body.text), at: 5 }];
        return { status: 200, body: { ok: true } };
      },
      "DELETE *api/oar/sessions/oar-t1/input/*": (req) => {
        note("task withdraw", req);
        queuedInputs = [];
        return { status: 200, body: { ok: true } };
      },
      "POST *chief/threads/c1/messages/*/steer": (req) => {
        note("send now", req);
        pending = [];
        return { status: 200, body: { ok: true } };
      },
      "POST *conversations/c1/messages*": (req) => {
        const body = note("send", req);
        const id = `m-${calls.length}`;
        talk = [...talk, say(id, "user", body.content, 10 + calls.length, String(body.clientMessageId))];
        if (body.arrival === "queue") pending = [...pending, { messageId: id, state: "queued" }];
        return { status: 200, body: { ok: true, messageId: id } };
      },
    },
  });
  await app.waitFor(size.reply ?? "正在看。");
  return { app, calls };
}

const height = (app: Awaited<ReturnType<typeof start>>["app"], id: string) => app.layout(id)!.height;

test("a wide message box is one line, becomes a box for a second line, and goes back when the words are gone", async () => {
  const { app } = await start();
  await app.waitUntil(() => height(app, "composer-bar") === 36);
  await app.type("composer-input", "好的");
  expect(height(app, "composer-bar")).toBe(36);
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "第二行");
  await app.waitUntil(() => height(app, "composer-bar") > 60);
  expect(app.layout("composer-input")!.y).toBeLessThan(app.layout("composer-plus-btn")!.y);
  await app.clear("composer-input");
  await app.waitUntil(() => height(app, "composer-bar") === 36);
});

test("where a line would hold only a few words the message box starts as a box", async () => {
  const { app } = await start({ width: 700 });
  await app.waitFor("composer-bar");
  expect(height(app, "composer-bar")).toBeGreaterThan(60);
});

test("a task has the same message box: the same tools, its own shape for its own width", async () => {
  const { app } = await start();
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-composer-bar");
  for (const part of ["plus-btn", "mic-btn", "input", "stop-btn"]) expect(app.shows(`task-thread-composer-${part}`)).toBe(true);
  expect(height(app, "task-thread-composer-bar")).toBeGreaterThan(60);
});

test("speaking to a task writes into the task's box and leaves the Coordinator's alone", async () => {
  const { app } = await start();
  await app.press("worker-row-t1");
  await app.press("task-thread-composer-mic-btn");
  await app.waitFor("voice-controls");
  expect(app.count("voice-controls")).toBe(1);
  expect(app.shows("composer-mic-btn")).toBe(true);
  expect(app.layout("voice-controls")!.x).toBeGreaterThan(app.layout("task-thread-composer-bar")!.x - 1);
});

test("Enter breaks into the reply, Command and Enter waits for it to end", async () => {
  const { app, calls } = await start();
  await app.type("composer-input", "先停一下");
  await app.keyboard.press("enter");
  await app.waitUntil(() => calls.length === 1);
  expect(calls[0]).toMatchObject({ what: "send", body: { arrival: "interrupt" } });
  expect(app.shows("queued-message")).toBe(false);

  await app.type("composer-input", "之后再写日志");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => calls.length === 2);
  expect(calls[1]).toMatchObject({ what: "send", body: { arrival: "queue" } });
  await app.waitFor("queued-message");
  expect(app.count("queued-message")).toBe(1);

  await app.press("queued-send-now");
  await app.waitUntil(() => !app.shows("queued-message"));
  expect(calls[2]!.what).toBe("send now");
  expect(app.shows("之后再写日志")).toBe(true);
});

test("a message sent while nothing runs is never shown as waiting", async () => {
  const { app, calls } = await start({ running: false });
  await app.type("composer-input", "写日志");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => calls.length === 1);
  await app.waitFor("text:写日志");
  expect(calls[0]!.body.arrival).toBe("queue");
});

test("a task queues and sends now the same way", async () => {
  const { app, calls } = await start();
  await app.press("worker-row-t1");
  await app.waitFor("任务正在进行。");
  await app.type("task-thread-composer-input", "再补一条测试");
  await app.keyboard.press("mod+enter");
  await app.waitFor("queued-message");
  expect(app.count("queued-message")).toBe(1);
  expect(calls[0]).toMatchObject({ what: "task send", body: { arrival: "queue", text: "再补一条测试" } });

  await app.press("queued-send-now");
  await app.waitUntil(() => !app.shows("queued-message"));
  expect(calls[1]).toMatchObject({ what: "task send", body: { arrival: "interrupt", clientMessageId: calls[0]!.body.clientMessageId } });
  expect(app.shows("再补一条测试")).toBe(true);
});

test("selection comment grows upward from a fixed bottom anchor with zero send-button shift and no empty bottom row", async () => {
  const reply = "这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处";
  const prelude = [
    say("u0", "user", "第一条历史消息用来把选区推到窗口中间", 1),
    say("a0", "assistant", "好的，这里保留足够多的上方空间，确保选区提问框在多行输入时可以完整向上生长而不顶到窗口边缘。", 2),
    say("u1", "user", "继续解释", 3),
  ];
  const { app } = await start({ running: false, reply, prelude });
  await app.waitFor(`text:${reply}`);
  await app.waitUntil(() => height(app, "composer-bar") === 36);
  await app.drag(`text:${reply}`, { x: 80 });
  await app.waitFor("selection-comment-input");
  const bar = app.layout("composer-bar")!;
  await app.type("selection-comment-input", "测试");
  const b1 = app.layout("selection-comment")!;
  const s1 = app.layout("selection-comment-send")!;
  expect(b1.height).toBe(36);
  expect(b1.height).toBe(bar.height);
  expect(s1.width).toBe(28);
  expect(s1.height).toBe(28);
  expect(Math.abs(b1.x + b1.width - (s1.x + s1.width) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(s1.y - b1.y - 4)).toBeLessThanOrEqual(1);

  await app.keyboard.press("shift+enter");
  await app.type("selection-comment-input", "测试");
  await app.waitUntil(() => height(app, "selection-comment") > b1.height);
  const b2 = app.layout("selection-comment")!;
  const s2 = app.layout("selection-comment-send")!;
  expect(b2.height - b1.height).toBeLessThanOrEqual(24);
  expect(Math.abs(b2.y + b2.height - (b1.y + b1.height))).toBeLessThanOrEqual(1);
  expect(Math.abs(s2.y - s1.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(s2.x - s1.x)).toBeLessThanOrEqual(1);

  await app.keyboard.press("shift+enter");
  await app.type("selection-comment-input", "测试");
  await app.waitUntil(() => height(app, "selection-comment") > b2.height);
  const b3 = app.layout("selection-comment")!;
  const s3 = app.layout("selection-comment-send")!;
  expect(b3.height - b2.height).toBeLessThanOrEqual(24);
  expect(Math.abs(b3.y + b3.height - (b1.y + b1.height))).toBeLessThanOrEqual(1);
  expect(Math.abs(s3.y - s1.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(s3.x - s1.x)).toBeLessThanOrEqual(1);

  await app.clear("selection-comment-input");
  await app.waitUntil(() => height(app, "selection-comment") === 36);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("selection-comment"));
});

test("typing a single-line numbered list stays a 36 pt pill until Shift+Enter adds a second line", async () => {
  const { app } = await start({ running: false });
  await app.waitUntil(() => height(app, "composer-bar") === 36);
  await app.type("composer-input", "1. ");
  await app.type("composer-input", "测试");
  await app.wait(150);
  expect(height(app, "composer-bar")).toBe(36);
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "测试");
  await app.waitUntil(() => height(app, "composer-bar") > 60);
});
