import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { open } from "./test/open-app";
import { taskTabMenu } from "./test/task-tab-menu";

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
const start = (network: Record<string, Route>, height = 820) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height,
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...network,
    },
  });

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
  await app.waitFor("work-tool-row");
  expect(app.shows("trace-turn")).toBe(false);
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
  await app.waitFor("乙更新");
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
  await app.waitFor("task-thread-composer-input");
  await taskTabMenu(app, "t1", "助手");
  await app.chooseMenuItem("助手 > pi · Working · 123456");
  await app.waitFor("助手已完成");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Helper · pi · Done")));
  await app.press("close-helper");
  await app.waitFor("父任务");
  expect(app.shows("助手已完成")).toBe(false);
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
  expect(app.shows("task-thread-composer-stop-btn")).toBe(true);
  await app.type("task-thread-composer-input", "补充说明");
  await app.press("task-thread-composer-send-btn");
  await app.waitFor("text:补充说明");
  expect(app.count("user-bubble")).toBe(1);
  await app.waitFor("收到补充");
  expect(app.shows("进行中，继续")).toBe(true);
  expect(app.count("user-bubble")).toBe(1);
});

test("live records follow the end of the transcript, but leave an owner reading earlier rows in place", async () => {
  const rows = Array.from({ length: 24 }, (_, i) =>
    rec("oar-1", i + 1, "error", { message: `第 ${i} 条：${"用来撑高的内容。".repeat(12)}` }),
  );
  const app = await start(
    {
      "GET *api/oar/sessions/oar-1/records*": page(...rows),
      "GET *api/oar/sessions/oar-1/events*": sse([
        { delay: 1500, body: frame(rec("oar-1", 25, "error", { message: "跟随到底" })) },
        { delay: 3000, body: frame(rec("oar-1", 26, "error", { message: "不要打断" })) },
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
  await app.waitFor("Running command");
  await app.press("task-thread-composer-stop-btn");
  expect(stops).toBe(1);
  await app.waitFor("Attempted to run commands");
  expect(app.shows("Stopped")).toBe(false);
  expect(app.shows("work-tool-row")).toBe(false);
  await app.press("trace-turn");
  await app.waitFor("Command stopped");
  expect(app.shows("Running command")).toBe(false);
  await app.press("worker-row-t2");
  await app.waitFor("额度用尽");
  expect(app.shows("用哪个分支？")).toBe(true);
  expect(app.shows("Running command")).toBe(false);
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
  await app.waitFor("work-tool-row");
  await app.waitFor("echo 79");
  expect(app.count("work-tool-row")).toBe(81);
  expect(app.shows("trace-group")).toBe(false);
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

test("an outage that lasts tells the owner, and the notice leaves once updates are back", async () => {
  let opens = 0;
  let down = true;
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "user", { text: "检查任务甲" })),
    "GET *api/oar/sessions/oar-1/events*": () => {
      opens += 1;
      return down && opens > 1 ? { status: 503, body: {} } : sse([{ body: "data: \n\n", delay: 50 }], opens > 1);
    },
  });
  await app.press("worker-row-t1");
  await app.waitFor("trace-reconnecting", { timeout: 8000 });
  down = false;
  await app.waitUntil(() => !app.shows("trace-reconnecting"), { timeout: 12000 });
});

test("the trace speaks the language the owner chose for the account, and switches with it", async () => {
  let locale = "zh";
  const app = await start({
    "GET *api/bootstrap": () => ({ status: 200, body: { ...BOOTSTRAP, user: { ...BOOTSTRAP.user, locale } } }),
    "GET *api/oar/sessions/oar-1/records*": page(
      rec("oar-1", 1, "tool", { tool: "bash", callId: "a", stage: "started", command: "ls" }),
      rec("oar-1", 2, "tool", { callId: "a", stage: "ended", result: "ok" }),
      rec("oar-1", 3, "tool", { tool: "bash", callId: "b", stage: "started", command: "sleep 9" }),
    ),
    "GET *api/oar/sessions/oar-1/events*": sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("正在运行命令");
  await app.waitFor("sleep 9");
  await app.waitFor("work-tool-row");
  expect(app.shows("运行命令")).toBe(true);
  expect(app.texts().filter((s) => /Run|Thinking|Worked/.test(s))).toEqual([]);
  locale = "en";
  await app.setLifecycle("inactive");
  await app.setLifecycle("active");
  await app.waitFor("Running command");
  expect(app.shows("Run Command")).toBe(true);
});

test("earlier records of a long session load on request, back to its first message", async () => {
  const asked: string[] = [];
  const app = await start({
    "GET *api/oar/sessions/oar-1/records*": (req) => {
      const before = new URL(req.url).searchParams.get("beforeSeq");
      if (before) asked.push(before);
      return before
        ? page(rec("oar-1", 1, "user", { control: "prompt", text: "最初的要求" }), rec("oar-1", 2, "assistant", { text: "第一次回复" }))
        : page(rec("oar-1", 3, "user", { control: "prompt", text: "后来的要求" }), rec("oar-1", 4, "assistant", { text: "最近的回复" }));
    },
    "GET *api/oar/sessions/oar-1/events*": sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("最近的回复");
  expect(app.shows("最初的要求")).toBe(false);
  await app.press("load-earlier-records");
  await app.waitFor("最初的要求");
  expect(app.shows("最近的回复")).toBe(true);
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
  await app.press("live-page-open");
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
  await app.waitFor("work-tool-row");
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
  expect(app.shows("message-work")).toBe(false);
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
  expect(app.texts().includes("Running command")).toBe(true);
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
          failedTurn("e1", `Coordinator quota exhausted on every account; next usable at ${back.toISOString()}`),
          ...(answered ? [{ id: "a1", role: "assistant", content: "在的" }] : []),
        ],
      },
    }),
    "POST *chief/threads/coord-1/retry": () => {
      retried += 1;
      answered = true;
      return { status: 200, body: {} };
    },
  });
  await app.waitFor("turn-failure");
  const at = `${String(back.getHours()).padStart(2, "0")}:${String(back.getMinutes()).padStart(2, "0")} 恢复`;
  expect(app.texts().some((text) => text.includes(at))).toBe(true);
  const line = app.layout("turn-failure")!;
  for (const action of ["turn-failure-swap", "turn-failure-retry"]) {
    const at = app.layout(action)!;
    expect(at.y >= line.y && at.y + at.height <= line.y + line.height).toBe(true);
  }
  await app.press("turn-failure-retry");
  await app.waitFor("在的");
  expect(retried).toBe(1);
  expect(app.shows("turn-failure-retry")).toBe(false);
  expect(app.texts().join(" ")).toContain("Antigravity 的额度用完了，");
  expect(app.texts().join(" ")).not.toContain("现在要用");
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
      body: { messages: [failedTurn("e1", "Coordinator quota exhausted on every account")] },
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
  expect(app.shows("trace-turn")).toBe(false);
  expect(app.texts().filter((s) => /^(Thought|Worked)/.test(s))).toEqual(["Thought for 4s"]);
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
  await app.waitFor("work-thought-row");
  const shown = app.texts();
  const order = ["Thought for 2s", "我先看目录。", "Ran command", "看完了。"].map((t) => shown.indexOf(t));
  expect(order[0] >= 0 && order[1] > order[0] && order[3] > order[1]).toBe(true);
});

test("a running thought names what it is about and settles into its time", async () => {
  const app = await start({
    [RECORDS]: page(
      rec("oar-1", 1, "user", { control: "prompt", text: "查一下" }),
      rec("oar-1", 2, "thinking", { text: "**Checking the sign-in flow**\n\nThe token" }),
    ),
    [LIVE]: sse([
      { delay: 400, body: frame(rec("oar-1", 5, "assistant", { text: "查到了" })) },
      { delay: 50, body: frame(rec("oar-1", 6, "lifecycle", { event: "turn_ended" })) },
    ]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("Thought for 3s");
  expect(app.shows("trace-turn")).toBe(false);
  expect(app.shows("Thinking: Checking the sign-in flow")).toBe(false);
});

test("1A: one WorkTrace wraps a mid-turn question, pinning it below when collapsed and in chronological order when expanded", async () => {
  const card = {
    kind: "ask_user_question",
    requestId: "ask-1",
    status: "answered",
    questions: [{ header: "渠道", question: "发布走哪个渠道？", options: [{ label: "稳定版" }, { label: "测试版" }] }],
    answers: [{ header: "渠道", choices: ["测试版"] }],
  };
  const app = await start(
    coordinatorNetwork(
      [
        say("u1", "user", "帮我发布", 1000),
        say("ask-1", "assistant", JSON.stringify(card), 9000),
        say("a1", "assistant", "已确认走测试版渠道。", 26000),
      ],
      [chief("co-1", { status: "idle" })],
      {
        "GET *api/oar/sessions/co-1/records*": page(
          { sessionId: "co-1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1000, kind: "user", payload: { text: "帮我发布" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 2, globalSeq: 2, at: 1500, kind: "tool", payload: { callId: "ft1", stage: "ended", tool: "查找合适的工具", input: { query: "list_tasks" }, output: "schema-1", result: "ok" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 3, globalSeq: 3, at: 1600, kind: "tool", payload: { callId: "ft2", stage: "ended", tool: "查找合适的工具", input: { query: "ask_user" }, output: "schema-2", result: "ok" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 4, globalSeq: 4, at: 1700, kind: "tool", payload: { callId: "ft3", stage: "ended", tool: "查找合适的工具", input: { query: "list_tasks" }, output: "schema-3", result: "ok" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 5, globalSeq: 5, at: 2000, kind: "thinking", payload: { text: "先查任务" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 6, globalSeq: 6, at: 5000, kind: "tool", payload: { callId: "t1", stage: "ended", tool: "list_tasks", input: {}, result: "[]" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 7, globalSeq: 7, at: 7000, kind: "tool", payload: { callId: "q1", stage: "started", tool: "ask_user", input: {} } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 8, globalSeq: 8, at: 15000, kind: "user", payload: { text: "测试版" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 9, globalSeq: 9, at: 16000, kind: "thinking", payload: { text: "再查记忆" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 10, globalSeq: 10, at: 22000, kind: "tool", payload: { callId: "t2", stage: "ended", tool: "memory_search", input: { query: "release" }, result: "failed" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 11, globalSeq: 11, at: 26000, kind: "assistant", payload: { text: "已确认走测试版渠道。" } },
          { sessionId: "co-1", runEpoch: 1, oarSeq: 12, globalSeq: 12, at: 26500, kind: "lifecycle", payload: { event: "turn_ended" } },
        ),
      },
    ),
  );
  await app.waitFor("question-receipt-ask-1");
  await app.waitFor("trace-turn");
  const turnY = app.layout("trace-turn")!.y;
  const qCollapsedY = app.layout("question-receipt-ask-1")!.y;
  const bodyY = app.layout("assistant-bubble")!.y;
  expect(turnY).toBeLessThan(qCollapsedY);
  expect(qCollapsedY).toBeLessThan(bodyY);
  expect(app.shows("text:Find Tools")).toBe(false);
  expect(app.texts().filter((t) => t.startsWith("Worked for")).length).toBe(1);
  expect(app.shows("text:Listed tasks")).toBe(false);

  await app.press("trace-turn");
  await app.waitFor("text:Searched tools 3 times");
  await app.waitFor("text:List tasks");
  await app.waitFor("text:Search Memory");
  const turnX = app.layout("trace-turn")!.x;
  const ftY = app.layout("text:Searched tools 3 times")!.y;
  const thoughtPreY = app.layout("text:Thought for 3s")!.y;
  const preY = app.layout("text:List tasks")!.y;
  const qExpandedY = app.layout("question-receipt-ask-1")!.y;
  const thoughtPostY = app.layout("text:Thought for 6s")!.y;
  const postY = app.layout("text:Search Memory")!.y;
  expect(ftY).toBeLessThan(thoughtPreY);
  expect(thoughtPreY).toBeLessThan(preY);
  expect(preY).toBeLessThan(qExpandedY);
  expect(qExpandedY).toBeLessThan(thoughtPostY);
  expect(thoughtPostY).toBeLessThan(postY);
  expect(app.shows("question-receipt-icon")).toBe(true);
  expect(app.shows("work-step-failure-icon")).toBe(true);
  expect(app.shows("text:3×")).toBe(false);
  expect(app.shows("text:list_tasks, ask_user")).toBe(false);
  expect(app.shows("text:release")).toBe(false);
  expect(app.shows("text:Failure")).toBe(false);
  expect(app.layout("text:Searched tools 3 times")!.x).toBe(turnX);
  expect(app.layout("text:Thought for 3s")!.x).toBe(turnX);
  expect(app.layout("text:List tasks")!.x).toBe(turnX);
  expect(app.layout("work-step-failure-icon")!.x).toBe(turnX);
  await app.press("text:Search Memory");
  await app.waitFor("work-tool-card");
  expect(app.shows("text:Failure")).toBe(true);
  await app.press("text:Search Memory");
  await app.press("text:Searched tools 3 times");
  await app.waitFor("work-tool-card");
  expect(app.texts().join("\n")).toContain("schema-1");
  expect(app.texts().join("\n")).toContain("schema-2");
  expect(app.texts().join("\n")).toContain("schema-3");
});

test("a pure group of three commands shows its semantic title directly without Worked for", async () => {
  const app = await start({
    [RECORDS]: page(
      rec("oar-1", 1, "user", { control: "prompt", text: "跑三条命令" }),
      rec("oar-1", 2, "tool", { tool: "bash", callId: "c1", stage: "ended", result: "ok", command: "printf 'pear\\napple' | sort" }),
      rec("oar-1", 3, "tool", { tool: "bash", callId: "c2", stage: "ended", result: "ok", command: "false" }),
      rec("oar-1", 4, "tool", { tool: "bash", callId: "c3", stage: "ended", result: "ok", command: "echo done" }),
      rec("oar-1", 5, "lifecycle", { event: "turn_ended" }),
    ),
    [LIVE]: sse([]),
  });
  await app.press("worker-row-t1");
  await app.waitFor("Ran 3 commands");
  expect(app.texts().filter((t) => t.startsWith("Worked for")).length).toBe(0);
  await app.press("trace-turn");
  await app.waitFor("text:printf 'pear\\napple' | sort");
  expect(app.shows("text:false")).toBe(true);
  expect(app.shows("text:echo done")).toBe(true);
});
