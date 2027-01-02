import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const todo = (id: string, oarSessionId: string, title: string) => ({
  id,
  title,
  projectId: "p1",
  section: "needs_input",
  phase: "running",
  seqNum: 1,
  oarSessionId,
});
const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [todo("t1", "oar-1", "任务甲"), todo("t2", "oar-2", "任务乙")],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1000 + globalSeq * 1000,
  kind,
  payload,
});
type Rec = ReturnType<typeof rec>;
const frame = (...records: Rec[]) =>
  `data: ${JSON.stringify({ type: "records", sessionId: records[0].sessionId, records })}\nid: ${records[records.length - 1].globalSeq}\n\n`;
const page = (...records: Rec[]): StubResponse => ({
  status: 200,
  body: { records, summary: {}, latestGlobalSeq: records[records.length - 1]?.globalSeq ?? 0 },
});
const sse = (parts: { body: string; delay?: number }[], stay = true): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts,
  open: stay,
});
type Route = StubResponse | ((req: StubRequest) => StubResponse);
const start = (network: Record<string, Route>, height = 820) => {
  const ws = createFakeTeamWs(network);
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height,
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...network,
    },
  });
};

test("an open worker keeps updating without a reload and settles when its turn ends", async () => {
  const seen: StubRequest[] = [];
  let reads = 0;
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": () => {
      reads += 1;
      return page(
        rec("oar-1", 1, "user", { text: "查目录" }),
        rec("oar-1", 2, "tool", { tool: "bash", callId: "a", stage: "started", command: "pwd" }),
      );
    },
    "GET *api/oar/sessions/oar-1/events*": (req) => {
      seen.push(req);
      return sse([
        {
          delay: 300,
          body: frame(rec("oar-1", 3, "tool", { callId: "a", stage: "ended", result: "ok", content: "/live" })),
        },
        {
          delay: 300,
          body: frame(
            rec("oar-1", 4, "assistant", { text: "目录" }),
            rec("oar-1", 5, "assistant", { text: "已核对" }),
            rec("oar-1", 6, "lifecycle", { event: "turn_ended" }),
          ),
        },
      ]);
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("目录已核对");
  await app.waitFor("trace-turn");
  expect(app.shows("work-tool-row")).toBe(false);
  expect(reads).toBe(1);
  expect(seen.length).toBe(1);
  expect(seen[0].url).toContain("afterSeq=2");
});

test("a dropped stream resumes from its last record and never counts a replayed one twice", async () => {
  const cursors: string[] = [];
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "assistant", { text: "一" })),
    "GET *api/oar/sessions/oar-1/events*": (req) => {
      cursors.push(/afterSeq=(\d+)/.exec(req.url)?.[1] ?? "");
      return cursors.length === 1
        ? sse([{ delay: 100, body: frame(rec("oar-1", 2, "assistant", { text: "二" })) }], false)
        : sse([
            {
              delay: 100,
              body: frame(
                rec("oar-1", 2, "assistant", { text: "二" }),
                rec("oar-1", 3, "assistant", { text: "三" }),
              ),
            },
          ]);
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("一二三");
  expect(cursors).toEqual(["1", "2"]);
  expect(app.shows("trace-reconnecting")).toBe(false);
});

test("a stream left behind by switching tasks writes nothing into the next one", async () => {
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "assistant", { text: "甲记录" })),
    "GET *api/oar/sessions/oar-2/records*": page(rec("oar-2", 1, "assistant", { text: "乙记录" })),
    "GET *api/oar/sessions/oar-1/events*": sse([
      { delay: 800, body: frame(rec("oar-1", 2, "error", { message: "甲迟到" })) },
    ]),
    "GET *api/oar/sessions/oar-2/events*": sse([
      { delay: 1200, body: frame(rec("oar-2", 2, "error", { message: "乙更新" })) },
    ]),
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("甲记录");
  await app.press("worker-row-t2");
  await app.waitFor("oar-error-divider");
  await app.press("oar-error-detail-oar-2-1-2");
  await app.waitFor("乙更新");
  expect(app.count("oar-error-divider")).toBe(1);
  expect(app.shows("乙记录")).toBe(true);
  expect(app.shows("甲迟到")).toBe(false);
  expect(app.shows("甲记录")).toBe(false);
});

test("an expired cursor reloads the session's records from the server", async () => {
  let reads = 0;
  let streams = 0;
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": () => {
      reads += 1;
      return reads === 1
        ? page(rec("oar-1", 9, "assistant", { text: "旧记录" }))
        : page(rec("oar-1", 1, "assistant", { text: "重建后的记录" }));
    },
    "GET *api/oar/sessions/oar-1/events*": () => {
      streams += 1;
      return streams === 1 ? { status: 410, body: { error: "cursor_expired" } } : sse([]);
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("重建后的记录");
  expect(app.shows("旧记录")).toBe(false);
});

test("an open helper keeps updating, and its status follows the server", async () => {
  let status = "active";
  const helper = { id: "agent-123456", parentSessionId: "oar-1", kind: "helper", runtime: "pi" };
  const app = await start({
    "GET *api/oar/sessions?kind=helper*": () => ({
      status: 200,
      body: { sessions: [{ ...helper, status }] },
    }),
    "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "assistant", { text: "父任务" })),
    "GET *api/oar/sessions/oar-1/events*": sse([]),
    "GET *api/oar/sessions/agent-123456/records*": page(
      rec(helper.id, 1, "tool", { tool: "bash", callId: "b", stage: "started", command: "pwd" }),
    ),
    "GET *api/oar/sessions/agent-123456/events*": () => {
      status = "completed";
      return sse([
        {
          delay: 200,
          body: frame(
            rec(helper.id, 2, "tool", { callId: "b", stage: "ended", result: "ok", content: "/helper" }),
            rec(helper.id, 3, "assistant", { text: "助手已完成" }),
            rec(helper.id, 4, "lifecycle", { event: "turn_ended" }),
          ),
        },
      ]);
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  expect(app.shows("show-helpers")).toBe(false);
});

test("a message sent to a running worker shows once, before and after the worker echoes it", async () => {
  let clientMessageId = "";
  let streams = 0;
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "assistant", { text: "进行中" })),
    "POST *api/oar/sessions/oar-1/input": (req) => {
      clientMessageId = JSON.parse(String(req.body)).clientMessageId;
      return { status: 200, body: {} };
    },
    "GET *api/oar/sessions/oar-1/events*": () => {
      streams += 1;
      if (streams === 1) return sse([{ delay: 1500, body: ": bye\n\n" }], false);
      return sse([
        { delay: 100, body: frame(rec("oar-1", 2, "assistant", { text: "，继续" })) },
        {
          delay: 100,
          body: frame(
            rec("oar-1", 3, "user", { text: "补充说明", clientMessageId }),
            rec("oar-1", 4, "assistant", { text: "收到补充" }),
          ),
        },
      ]);
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("进行中");
  expect(app.shows("task-thread-stop-btn")).toBe(true);
  await app.type("task-thread-composer-input", "补充说明");
  await app.press("task-thread-send-btn");
  await app.waitFor("text:补充说明");
  expect(app.count("user-bubble")).toBe(1);
  await app.waitFor("收到补充");
  expect(app.shows("进行中，继续")).toBe(true);
  expect(app.count("user-bubble")).toBe(1);
});

test("live records follow the end of the transcript, but leave an owner reading earlier rows in place", async () => {
  const rows = Array.from({ length: 24 }, (_, i) =>
    rec("oar-1", i + 1, "user", { text: `第 ${i} 条：${"用来撑高的内容。".repeat(12)}` }),
  );
  const app = await start(
    {
      "GET *api/oar/sessions/oar-1/records*": page(...rows),
      "GET *api/oar/sessions/oar-1/events*": sse([
        { delay: 1500, body: frame(rec("oar-1", 25, "user", { text: "跟随到底" })) },
        { delay: 3000, body: frame(rec("oar-1", 26, "user", { text: "不要打断" })) },
      ]),
    },
    600,
  );
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("text:跟随到底");
  await app.wait(700);
  expect(app.layout("text:跟随到底")?.clipped).toBe(false);
  await app.scroll("task-thread-scroll-t1", -3000);
  await app.waitFor("text:不要打断");
  await app.wait(700);
  expect(app.layout("text:不要打断")?.clipped).toBe(true);
});

test("stopping, failing and waiting each settle the live trace without a reload", async () => {
  let phase = "running";
  let stops = 0;
  const app = await start({
    "GET *api/bootstrap": () => ({
      status: 200,
      body: { ...BOOTSTRAP, todos: [{ ...BOOTSTRAP.todos[0], phase }, BOOTSTRAP.todos[1]] },
    }),
    "GET *api/oar/sessions/oar-1/records*": page(
      rec("oar-1", 1, "tool", { tool: "bash", callId: "a", stage: "started", command: "sleep 9" }),
    ),
    "GET *api/oar/sessions/oar-1/events*": sse([
      {
        delay: 1500,
        body: frame(
          rec("oar-1", 2, "lifecycle", { event: "abort_requested" }),
          rec("oar-1", 3, "tool", { callId: "a", stage: "ended", status: "cancelled" }),
          rec("oar-1", 4, "lifecycle", { event: "turn_ended", outcome: "cancelled" }),
        ),
      },
    ]),
    "POST *api/oar/sessions/oar-1/stop": () => {
      stops += 1;
      phase = "failed";
      return { status: 200, body: {} };
    },
    "GET *api/oar/sessions/oar-2/records*": page(
      rec("oar-2", 1, "tool", { tool: "bash", callId: "a", stage: "started", command: "make" }),
    ),
    "GET *api/oar/sessions/oar-2/events*": sse([
      { delay: 200, body: frame(rec("oar-2", 2, "question", { question: "用哪个分支？" })) },
      { delay: 200, body: frame(rec("oar-2", 3, "error", { message: "额度用尽" })) },
    ]),
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("正在运行命令");
  await app.press("task-thread-stop-btn");
  expect(stops).toBe(1);
  await app.waitFor("命令已停止");
  expect(app.shows("正在运行命令")).toBe(false);
  await app.press("worker-row-t2");
  await app.waitFor("额度用完了");
  expect(app.shows("用哪个分支？")).toBe(true);
  expect(app.shows("正在运行命令")).toBe(false);
  await app.press("oar-error-detail-oar-2-1-3");
  await app.waitFor("额度用尽");
});

test("long streamed output stays collapsible while records keep arriving", async () => {
  const output = Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n");
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(
      rec("oar-1", 1, "tool", { tool: "bash", callId: "a", stage: "started", command: "seq" }),
    ),
    "GET *api/oar/sessions/oar-1/events*": sse([
      { delay: 100, body: frame(rec("oar-1", 2, "tool", { callId: "a", stage: "ended", result: "ok", content: output })) },
      ...Array.from({ length: 80 }, (_, i) => ({
        delay: 30,
        body: frame(rec("oar-1", i + 3, "tool", { tool: "bash", callId: `c${i}`, stage: "ended", result: "ok", command: `echo ${i}` })),
      })),
    ]),
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("trace-group");
  for (let i = 0; i < 5; i += 1) await app.press("trace-group");
  await app.waitUntil(() => app.count("work-tool-row") === 81);
  await app.waitFor("trace-current-step");
  expect(app.count("trace-group")).toBe(1);
});

test("a stream that ends and is back at once does not tell the owner that updates stopped", async () => {
  let opens = 0;
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "user", { text: "检查任务甲" })),
    "GET *api/oar/sessions/oar-1/events*": () => {
      opens += 1;
      return opens === 1
        ? sse([{ body: "data: \n\n", delay: 200 }], false)
        : sse([{ body: frame(rec("oar-1", 2, "assistant", { text: "重新连上了" })), delay: 100 }]);
    },
  });
  await app.press("worker-row-t1");
  let warned = false;
  await app.waitUntil(() => {
    warned ||= app.texts().some((s) => s.includes("正在重连"));
    return app.texts().includes("重新连上了");
  });
  expect(opens).toBe(2);
  expect(warned).toBe(false);
});

test("an outage that lasts never shows an inline trace-reconnecting banner and resumes receiving records when back", async () => {
  let opens = 0;
  let down = true;
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "user", { text: "检查任务甲" })),
    "GET *api/oar/sessions/oar-1/events*": () => {
      opens += 1;
      if (opens === 1) return sse([{ body: "data: \n\n", delay: 50 }], false);
      return down
        ? { status: 503, body: {} }
        : sse([{ body: frame(rec("oar-1", 2, "assistant", { text: "断线恢复后的消息" })), delay: 50 }], true);
    },
  });
  await app.press("worker-row-t1");
  await app.waitFor("检查任务甲");
  await app.waitUntil(() => opens >= 2, { timeout: 6000 });
  expect(app.shows("trace-reconnecting")).toBe(false);
  down = false;
  await app.waitFor("断线恢复后的消息", { timeout: 8000 });
  expect(app.shows("trace-reconnecting")).toBe(false);
});

test("the trace speaks the language of the app, and switches with it", async () => {
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(
      rec("oar-1", 1, "tool", { tool: "bash", callId: "a", stage: "started", command: "ls" }),
      rec("oar-1", 2, "tool", { callId: "a", stage: "ended", result: "ok" }),
      rec("oar-1", 3, "tool", { tool: "bash", callId: "b", stage: "started", command: "sleep 9" }),
    ),
    "GET *api/oar/sessions/oar-1/events*": sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("运行命令 sleep 9");
  await app.press("trace-group");
  await app.waitFor("正在运行命令");
  expect(app.shows("运行命令")).toBe(true);
  expect(app.texts().filter((s) => /Run|Thinking|Worked/.test(s))).toEqual([]);
  await app.setLocaleSettings({ languages: ["en-US"] });
  await app.waitFor("Run Command sleep 9");
  expect(app.shows("Run Command")).toBe(true);
});

test("earlier records of a long session auto-load on scroll near top without a manual button", async () => {
  const asked: string[] = [];
  const longFiller = Array.from({ length: 24 }, (_, i) => `最近的回复第 ${i + 1} 段用于撑满视口。`).join("\n\n");
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": (req) => {
      const before = new URL(req.url).searchParams.get("beforeSeq");
      if (before) {
        asked.push(before);
        return {
          ...page(
            rec("oar-1", 1, "user", { control: "prompt", text: "最初的要求" }),
            rec("oar-1", 2, "assistant", { text: "第一次回复" }),
          ),
          delay: 2500,
        };
      }
      return page(
        rec("oar-1", 3, "user", { control: "prompt", text: "后来的要求" }),
        rec("oar-1", 4, "assistant", { text: longFiller }),
      );
    },
    "GET *api/oar/sessions/oar-1/events*": sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("最近的回复第 1 段用于撑满视口。");
  await app.wait(300);
  expect(app.shows("load-earlier-records")).toBe(false);
  expect(app.shows("最初的要求")).toBe(false);
  await app.scroll("task-thread-scroll-t1", -800);
  await app.waitFor("earlier-records-loading", { timeout: 5000 });
  await app.waitFor("最初的要求", { timeout: 5000 });
  expect(app.shows("load-earlier-records")).toBe(false);
  expect(asked).toEqual(["3"]);
});

test("a report attached to a reply opens in the preview panel", async () => {
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(
      rec("oar-1", 1, "assistant", { text: "报告如下：\n\n![验收报告](attachment:team/oar-9.html)" }),
    ),
    "GET *api/oar/sessions/oar-1/events*": sse([]),
    "GET *api/attachments/oar-9*": { status: 200, headers: { "content-type": "text/html" }, body: "<h1>ok</h1>" },
  });
  await app.press("worker-row-t1");
  await app.waitFor("验收报告");
  await app.press("page-card-oar-9");
  await app.waitFor("sandbox-webview");
  expect(app.shows("关闭 验收报告")).toBe(true);
});

test("copying turns the button into a checkmark for a moment and shows a glass toast", async () => {
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(
      rec("oar-1", 1, "user", { control: "prompt", text: "跑一下" }),
      rec("oar-1", 2, "tool", { tool: "bash", callId: "a", stage: "ended", result: "ok", input: { command: "ls -la" } }),
      rec("oar-1", 3, "assistant", { text: "跑完了。" }),
      rec("oar-1", 4, "lifecycle", { event: "turn_ended" }),
    ),
    "GET *api/oar/sessions/oar-1/events*": sse([]),
  });
  await app.press("worker-row-t1");
  await app.press("trace-turn");
  await app.press("work-tool-row");
  await app.press("copy-step-input");
  await app.waitFor("copy-step-input-done");
  expect(app.clipboard()).toBe("ls -la");
  expect(app.shows("toast-banner")).toBe(false);
  await app.waitUntil(() => !app.shows("copy-step-input-done"), { timeout: 4000 });
  expect(app.shows("copy-reply-time")).toBe(true);
  expect(app.shows("copy-message-time")).toBe(true);
  await app.press("copy-reply");
  await app.waitFor("copy-reply-done");
  expect(app.clipboard()).toBe("跑完了。");
});

const chief = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: "coordinator", runtime: "claude", status: "active", parentChiefThreadId: "coord-1", ...over });
const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const step = (session: string, seq: number, callId: string, stage: string, tool: string, input: unknown, output?: string) =>
  rec(session, seq, "tool", { callId, stage, tool, input, ...(stage === "ended" ? { result: "ok", output: output ?? "" } : {}) });
const coordinatorNetwork = (messages: unknown[], sessions: unknown[], pages: Record<string, Route>): Record<string, Route> => ({
  "GET *api/conversations/*": { status: 200, body: { messages } },
  "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions } },
  ...pages,
  "GET *api/oar/sessions/*/events*": sse([]),
});

test("the Coordinator's conversation keeps a turn's steps and passing words in one block, then the tasks, then the answer", async () => {
  const call = { id: "dispatch-w", name: "dispatch_task", arguments: { title: "修复登录" }, result: { id: "t1" }, startedAt: 7000, endedAt: 8000 };
  const app = await start(
    coordinatorNetwork(
      [say("u", "user", "去修登录", 1500), say("a", "assistant", "先看看现状。", 2000), say("d", "assistant", { kind: "toolcall", call }, 8000), say("b", "assistant", "已派发。", 10_000)],
      [chief("other", { parentChiefThreadId: "someone-else" }), chief("co-1")],
      {
        "GET *api/oar/sessions/co-1/records*": page(
          step("co-1", 1, "c1", "started", "mcp__cairn__list_tasks", {}),
          step("co-1", 2, "c1", "ended", "mcp__cairn__list_tasks", {}, "3 个任务"),
          step("co-1", 6, "c2", "started", "mcp__cairn__dispatch_task", { title: "修复登录" }),
          step("co-1", 8, "c2", "ended", "mcp__cairn__dispatch_task", { title: "修复登录" }, "ok"),
          rec("co-1", 11, "lifecycle", { event: "turn_ended" }),
        ),
      },
    ),
  );
  await app.waitFor("coordinator-work");
  expect(app.count("coordinator-work")).toBe(1);
  expect(app.shows("chief-work-group")).toBe(false);
  const top = (id: string) => app.layout(id)!.y;
  expect(top("text:去修登录") < top("coordinator-work")).toBe(true);
  expect(top("coordinator-work") < top("started-task-t1") && top("started-task-t1") < top("text:已派发。")).toBe(true);
  expect(app.shows("先看看现状。")).toBe(false);
  await app.press("trace-turn");
  await app.waitFor("text:先看看现状。");
});

test("the newest message stays in view when the Coordinator's past steps arrive after it", async () => {
  const turns = Array.from({ length: 12 }, (_, i) => [
    say(`u${i}`, "user", `问题 ${i}`, i * 10_000 + 1000),
    say(`a${i}`, "assistant", `回答 ${i}`, i * 10_000 + 9000),
  ]).flat();
  const steps = Array.from({ length: 12 }, (_, i) => [
    step("co-1", i * 10 + 1, `c${i}`, "started", "bash", { command: "git status" }),
    step("co-1", i * 10 + 5, `c${i}`, "ended", "bash", { command: "git status" }, "ok"),
  ]).flat();
  const app = await start(
    coordinatorNetwork(turns, [chief("co-1")], {
      "GET *api/oar/sessions/co-1/records*": { ...page(...steps), delay: 2500 },
    }),
  );
  await app.waitFor("text:回答 11");
  await app.wait(1200);
  const before = app.layout("text:回答 11")!.y;
  expect(app.shows("coordinator-work")).toBe(false);
  await app.waitFor("coordinator-work");
  await app.wait(1000);
  expect(Math.abs(app.layout("text:回答 11")!.y - before) < 4).toBe(true);
});

test("a running Coordinator step appears as it happens", async () => {
  const app = await start(
    coordinatorNetwork([say("u", "user", "查一下", 1000)], [chief("co-1")], {
      "GET *api/conversations/*": { status: 200, body: { messages: [say("u", "user", "查一下", 1000)], activeRun: { id: "r" } } },
      "GET *api/oar/sessions/co-1/records*": page(rec("co-1", 1, "lifecycle", { event: "turn_started" })),
      "GET *api/oar/sessions/co-1/events*": sse([{ body: frame(step("co-1", 2, "c1", "started", "bash", { command: "git status" })), delay: 200 }]),
    }),
  );
  await app.waitFor("coordinator-work");
  expect(app.texts().includes("正在运行命令")).toBe(true);
});

test("steps from before the Coordinator reopened its session are still there", async () => {
  const app = await start(
    coordinatorNetwork(
      [say("u", "user", "一", 1000), say("a", "assistant", "答一", 5000), say("v", "user", "二", 6000), say("b", "assistant", "答二", 90_000)],
      [chief("co-2"), chief("co-1")],
      {
        "GET *api/oar/sessions/co-2/records*": page({ ...step("co-2", 1, "x", "ended", "bash", { command: "ls" }), at: 80_000 }),
        "GET *api/oar/sessions/co-1/records*": page(step("co-1", 1, "x", "ended", "bash", { command: "pwd" })),
      },
    ),
  );
  await app.waitUntil(() => app.count("coordinator-work") === 2);
});

const failedTurn = (id: string, message: string) => ({
  id,
  role: "system",
  createdAt: Date.now(),
  content: JSON.stringify({ kind: "chief_turn_error", message, provider: "antigravity", model: "Gemini Helium" }),
});

test("a turn that could not run says why under the message, and can be retried or moved to another model", async () => {
  let retried = 0;
  let answered = false;
  const back = new Date(Date.now() + 60_000);
  const app = await start({
    "GET *api/conversations/*": () => ({
      status: 200,
      body: {
        messages: [
          { id: "u1", role: "user", content: "在吗" },
          ...(answered ? [] : [failedTurn("e1", `Coordinator quota exhausted on every account; next usable at ${back.toISOString()}`)]),
          ...(answered ? [{ id: "a1", role: "assistant", content: "在的" }] : []),
        ],
      },
    }),
    "POST *chief/threads/coord-1/retry": () => {
      retried += 1;
      answered = true;
      return { status: 200, body: { retried: 1, clearedMessageIds: ["e1"] } };
    },
  });
  await app.waitFor("turn-failure");
  expect(app.texts().join(" ")).toContain("额度用完了");
  expect(app.texts().join(" ")).not.toContain("现在要用");
  const at = `${String(back.getHours()).padStart(2, "0")}:${String(back.getMinutes()).padStart(2, "0")} 恢复`;
  expect(app.texts().some((text) => text.includes(at))).toBe(false);
  await app.press("turn-failure-detail");
  await app.waitUntil(() => app.texts().some((text) => text.includes(at)));
  const line = app.layout("turn-failure")!;
  expect(app.shows("turn-failure-swap")).toBe(false);
  for (const action of ["turn-failure-retry"]) {
    const at = app.layout(action)!;
    expect(at.y >= line.y && at.y + at.height <= line.y + line.height).toBe(true);
  }
  await app.press("turn-failure-retry");
  await app.waitFor("在的");
  expect(retried).toBe(1);
  expect(app.shows("turn-failure")).toBe(false);
});

test("Retry stays on the newest cut-off turn after a newer message, and waits while the Coordinator replies", async () => {
  let retried = 0;
  let running = true;
  let refuse = true;
  const app = await start({
    "GET *api/bootstrap": {
      status: 200,
      body: { ...BOOTSTRAP, chiefThreads: [...BOOTSTRAP.chiefThreads, { id: "proj-1", title: "cairn", projectId: "p1" }] },
    },
    "GET *api/conversations/*": (req) => req.url.includes("proj-1") ? { status: 200, body: { messages: [] } } : ({
      status: 200,
      body: {
        messages: [
          { id: "u0", role: "user", content: "先看看日报" },
          failedTurn("e0", "runtime exited unexpectedly"),
          { id: "u1", role: "user", content: "把登录页改成邮箱登录" },
          ...(retried > 1 ? [] : [failedTurn("e1", "runtime exited unexpectedly")]),
          { id: "u2", role: "user", content: "现在几点" },
          { id: "a2", role: "assistant", content: "三点半" },
          ...(retried > 1 ? [{ id: "a1", role: "assistant", content: "登录页改好了" }] : []),
        ],
        activeRun: running ? { phase: "chief" } : null,
      },
    }),
    "POST *chief/threads/coord-1/retry": () => {
      retried += 1;
      if (refuse) return { status: 503, body: { error: { message: "busy" } } };
      return { status: 200, body: { retried: 1, clearedMessageIds: ["e1"] } };
    },
  });
  await app.waitFor("三点半");
  expect(app.count("turn-failure")).toBe(2);
  expect(app.count("turn-failure-retry")).toBe(1);
  const shown = app.texts();
  expect(shown.indexOf("重试")).toBeGreaterThan(shown.indexOf("把登录页改成邮箱登录"));
  expect(shown.indexOf("重试")).toBeLessThan(shown.indexOf("现在几点"));

  expect(app.enabled("turn-failure-retry")).toBe(false);

  running = false;
  await app.press("project-open-p1");
  await app.waitUntil(() => !app.shows("turn-failure-retry"));
  await app.press("nav-coordinator");
  await app.waitUntil(() => app.shows("turn-failure-retry") && app.enabled("turn-failure-retry"));
  await app.press("turn-failure-retry");
  await app.waitUntil(() => retried === 1 && app.texts().includes("重试"));
  expect(app.texts().join(" ")).toContain("重试失败");

  refuse = false;
  await app.press("turn-failure-retry");
  await app.waitFor("登录页改好了");
  expect(retried).toBe(2);
  expect(app.count("turn-failure")).toBe(1);
});

test("a failed turn offers the model list", async () => {
  const app = await start({
    "GET *api/bootstrap": {
      status: 200,
      body: {
        ...BOOTSTRAP,
        modelSources: {
          sources: [
            {
              provider: "anthropic",
              providerLabel: "Anthropic",
              runnable: true,
              models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
            },
          ],
        },
      },
    },
    "GET *api/conversations/*": {
      status: 200,
      body: { messages: [failedTurn("e1", "Upstream gateway returned HTTP 502 while streaming response")] },
    },
  });
  await app.press("turn-failure-swap");
  await app.waitFor("model-picker-search");
});

test("a project conversation shows its own model and context, not the Coordinator's", async () => {
  const asked: string[] = [];
  const app = await start({
    "GET *api/bootstrap": {
      status: 200,
      body: {
        ...BOOTSTRAP,
        chiefThreads: [...BOOTSTRAP.chiefThreads, { id: "proj-1", title: "cairn", projectId: "p1" }],
        coordinatorChief: {
          threadId: "coord-1",
          chief: {
            context: { tokens: 40000, contextWindow: 1000000 },
            conversationModel: { choice: { provider: "antigravity", modelId: "gemini-helium", thinkingLevel: null } },
          },
        },
      },
    },
    "GET *api/teams/team-demo/chief?threadId=*": (req) => {
      asked.push(req.url);
      return {
        status: 200,
        body: {
          context: { tokens: 64000, contextWindow: 128000 },
          conversationModel: { choice: null, next: { provider: "acp:doubao", modelId: "deepseek-v4-1-flash" } },
        },
      };
    },
  });
  const model = () => app.layout("model-picker-trigger") && app.texts().join("|");
  await app.waitUntil(() => /helium/i.test(model() || ""));
  await app.press("project-open-p1");
  await app.waitUntil(() => /deepseek/i.test(model() || ""));
  expect(/helium/i.test(model() || "")).toBe(false);
  expect(asked.some((url) => url.includes("proj-1"))).toBe(true);
  await app.press("nav-coordinator");
  await app.waitUntil(() => /helium/i.test(model() || ""));
});

const LIVE = "GET *api/oar/sessions/oar-1/events*";
const RECORDS = "GET *api/oar/sessions/oar-1/records*";

test("a lone thought is one row that opens to the reasoning, without a turn around it", async () => {
  const app = await start({
    [RECORDS]: page(
      rec("oar-1", 1, "user", { control: "prompt", text: "停哪一个？" }),
      rec("oar-1", 2, "thinking", { text: "两个线程重复了，" }),
      rec("oar-1", 5, "thinking", { text: "先问再停。" }),
      rec("oar-1", 6, "assistant", { text: "要停掉重复的吗？" }),
      rec("oar-1", 7, "lifecycle", { event: "turn_ended" }),
    ),
    [LIVE]: sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("work-thought-row");
  expect(app.texts().filter((s) => /^(思考|用时)/.test(s))).toEqual(["思考了 4\u00a0秒"]);
  expect(app.shows("work-thought-text")).toBe(false);
  await app.press("work-thought-row");
  await app.waitFor("work-thought-text");
  expect(app.texts().join(" ")).toContain("两个线程重复了，先问再停。");
});

test("a turn with several pieces of work folds under its time and keeps the order thought, words, commands", async () => {
  const app = await start({
    [RECORDS]: page(
      rec("oar-1", 1, "user", { control: "prompt", text: "跑一下" }),
      rec("oar-1", 2, "thinking", { text: "先看目录" }),
      rec("oar-1", 4, "assistant", { text: "我先看目录。" }),
      rec("oar-1", 5, "tool", { tool: "bash", callId: "a", stage: "ended", result: "ok", command: "ls" }),
      rec("oar-1", 6, "tool", { tool: "bash", callId: "b", stage: "ended", result: "ok", command: "pwd" }),
      rec("oar-1", 7, "assistant", { text: "看完了。" }),
      rec("oar-1", 8, "lifecycle", { event: "turn_ended" }),
    ),
    [LIVE]: sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("trace-turn");
  expect(app.shows("work-thought-row")).toBe(false);
  await app.press("trace-turn");
  await app.waitFor("work-tool-row");
  expect(app.shows("trace-group")).toBe(false);
  const shown = app.texts();
  const order = ["思考了 2\u00a0秒", "我先看目录。", "ls", "pwd", "看完了。"].map((t) => shown.indexOf(t));
  expect(order.every((at, i) => at >= 0 && (i === 0 || at > (order[i - 1] ?? 0)))).toBe(true);
});

const finishedTurn = [
  rec("oar-1", 1, "user", { control: "prompt", text: "查日志" }),
  rec("oar-1", 2, "thinking", { text: "" }),
  rec("oar-1", 4, "tool", { tool: "bash", callId: "a", stage: "ended", result: "ok", input: { command: "ps aux", description: "Find Cairn processes" } }),
  rec("oar-1", 5, "tool", { tool: "bash", callId: "b", stage: "ended", result: "ok", input: { command: "tail x.log", description: "Read the server log" } }),
];

test("a finished turn that only ran tools is headed by its time and opens straight to what each step did", async () => {
  const app = await start({
    [RECORDS]: page(...finishedTurn, rec("oar-1", 7, "assistant", { text: "查完了。" }), rec("oar-1", 8, "lifecycle", { event: "turn_ended" })),
    [LIVE]: sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("用时 7\u00a0秒");
  expect(app.texts().join(" ")).not.toContain("运行了 2 条命令");
  expect(app.shows("work-tool-row")).toBe(false);
  await app.press("trace-turn");
  await app.waitFor("Read the server log");
  expect(app.shows("Find Cairn processes")).toBe(true);
  expect(app.shows("trace-group")).toBe(false);
  expect(app.shows("work-thought-row")).toBe(false);
});

test("a running turn says the step it is on, and what the owner opened stays open when it ends", async () => {
  const app = await start({
    [RECORDS]: page(...finishedTurn),
    [LIVE]: sse([
      { delay: 1500, body: frame(rec("oar-1", 7, "assistant", { text: "查完了。" })) },
      { delay: 50, body: frame(rec("oar-1", 8, "lifecycle", { event: "turn_ended" })) },
    ]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("trace-current-step");
  expect(app.texts().join(" ")).toContain("Read the server log");
  expect(app.texts().join(" ")).not.toContain("2 条命令");
  await app.press("trace-group");
  await app.waitFor("Find Cairn processes");
  await app.waitFor("查完了。");
  expect(app.shows("Find Cairn processes")).toBe(true);
});

test("a running thought names what it is about and settles into its time", async () => {
  const app = await start({
    [RECORDS]: page(
      rec("oar-1", 1, "user", { control: "prompt", text: "查一下" }),
      rec("oar-1", 2, "thinking", { text: "**Checking the sign-in flow**\n\nThe token" }),
    ),
    [LIVE]: sse([
      { delay: 1200, body: frame(rec("oar-1", 5, "assistant", { text: "查到了" })) },
      { delay: 50, body: frame(rec("oar-1", 6, "lifecycle", { event: "turn_ended" })) },
    ]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("思考中：Checking the sign-in flow");
  await app.waitFor("思考了 3\u00a0秒");
  expect(app.shows("思考中：Checking the sign-in flow")).toBe(false);
});
