import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const TODO = "todo-ask";
const SESSION = "oar-ask";
const BASE = new Date(2027, 0, 2, 10, 0).getTime();

function network() {
  const card = {
    kind: "ask_user_question",
    requestId: "ask-1",
    status: "pending",
    todoId: TODO,
    askedFor: [`oar-question-session:${SESSION}`],
    questions: [{ header: "发布渠道", question: "先发哪个渠道？", options: [{ label: "稳定版" }, { label: "测试版" }] }],
    answers: null as unknown,
  };
  const todo = {
    id: TODO,
    title: "整理发布步骤",
    projectId: "p1",
    section: "needs_input",
    phase: "needs_input",
    oarSessionId: SESSION,
    latestBuildId: "b1",
    seqNum: 7,
    execution: { runtime: "antigravity", modelId: "gemini-3.8-flash" },
  };
  const record = (seq: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: SESSION, runEpoch: 1, oarSeq: seq, seq, globalSeq: seq, at: BASE + 20_000 * seq, kind, payload });
  const call = (seq: number, id: string, tool: string, input: Record<string, unknown>) => [
    record(seq, "tool", { stage: "started", callId: id, tool, input: JSON.stringify(input) }),
    record(seq + 1, "tool", { stage: "ended", callId: id, content: [{ type: "text", text: "ok" }], result: "ok" }),
  ];
  const message = () => ({ id: "ask-1", role: "assistant", content: JSON.stringify(card), createdAt: BASE + 160_000 });
  return {
    "GET *api/bootstrap": () => ({
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", locale: "zh" },
        projects: [{ id: "p1", name: "cairn" }],
        todos: [todo],
        tasks: {
          entries: [
            {
              kind: "todo",
              ...todo,
              ...(card.status === "pending"
                ? { question: { requestId: "ask-1", threadId: "c1", projectId: "p1", text: "先发哪个渠道？", content: card } }
                : {}),
            },
          ],
        },
        machines: [{ id: "m1", name: "Mac mini", online: true }],
        chiefThreads: [{ id: "c1", projectId: null }],
        coordinatorChief: { threadId: "c1" },
      },
    }),
    "GET *conversations/c1/messages*": () => ({ status: 200, body: { messages: [message()] } }),
    [`GET *api/oar/sessions/${SESSION}/records*`]: {
      status: 200,
      body: {
        records: [
          record(1, "user", { text: "整理发布步骤，再告诉我先发哪个渠道。" }),
          ...call(2, "c1", "run_command", { CommandLine: "git log --oneline -5" }),
          ...call(4, "c2", "run_command", { CommandLine: "cat docs/release.md" }),
          ...call(6, "c3", "call_mcp_tool", { ServerName: "cairn-worker", ToolName: "ask_user", Arguments: {} }),
          record(8, "assistant", { text: "等待你的决定。" }),
          record(9, "lifecycle", { event: "turn_ended", outcome: "completed" }),
        ],
        hasMore: false,
      },
    },
    [`GET *api/oar/sessions/${SESSION}`]: { status: 200, body: { id: SESSION, status: "warm_idle", runtime: "antigravity" } },
    [`GET *api/todos/${TODO}`]: () => ({ status: 200, body: { ...todo, session: { id: SESSION, status: "warm_idle" } } }),
    "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
    "POST *questions/*/cancel": () => {
      card.status = "cancelled";
      return { status: 200, body: { ok: true } };
    },
  };
}

test("a task's steps stay in sight for as long as its question waits", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: network(),
  });
  await app.waitFor(`worker-row-${TODO}`);
  await app.press(`worker-row-${TODO}`);
  await app.waitFor("text:等待你的决定。");
  await app.wait(400);
  // One card: beside the steps while the task is in front, else in the Coordinator chat.
  expect(app.count("question-panel")).toBe(1);
  await app.screenshot("dist/nsh-screenshots/one-card-task.png").catch(() => undefined);
  expect(app.texts().join(" ")).toContain("运行 2 条命令");
  expect(app.shows("trace-turn")).toBe(false);

  await app.press("right-close-btn");
  await app.waitUntil(() => !app.shows("task-thread-composer-input") && app.count("question-panel") === 1);
  await app.screenshot("dist/nsh-screenshots/one-card-chat.png").catch(() => undefined);
  await app.press(`worker-row-${TODO}`);
  await app.waitFor("text:等待你的决定。");

  await app.press("text:不回答");
  await app.waitFor("trace-turn");
  await app.waitUntil(() => !app.texts().join(" ").includes("运行 2 条命令"));
});
