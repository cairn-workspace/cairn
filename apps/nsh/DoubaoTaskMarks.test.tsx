import { expect, test, type StubResponse } from "nsh/test";
import { createFakeTeamWs } from "./test/fake-team-ws";
import { open } from "./test/open-app";

const sse: StubResponse = {
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
};

const emptyRecords: StubResponse = {
  status: 200,
  body: { records: [], summary: {}, latestGlobalSeq: 0 },
};

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, todoId: string, at: number) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result: { id: todoId }, startedAt: at - 1, endedAt: at } }, at);

test("Doubao ACP task renders Doubao mark on task card, right tab, and before-log header", async () => {
  const messages = [
    say("u", "user", "Dispatch tasks across Claude, Codex, and Doubao", 1000),
    say("a", "assistant", "Dispatched three tasks.", 2000),
    made("d1", "t1", 3000),
    made("d2", "t2", 3500),
    made("d3", "t3", 4000),
  ];
  const todos = [
    { id: "t1", title: "Fix login flow", projectId: "p1", section: "working", phase: "building", seqNum: 1, oarSessionId: "oar-t1", execution: { runtime: "claude", provider: "anthropic", modelId: "claude-sonnet-4-5" } },
    { id: "t2", title: "Write release notes", projectId: "p1", section: "working", phase: "building", seqNum: 2, oarSessionId: "oar-t2", execution: { runtime: "codex", provider: "openai-codex", modelId: "gpt-5.3-codex" } },
    { id: "t3", title: "Audit Doubao ACP marks", projectId: "p1", section: "working", phase: "building", seqNum: 3, oarSessionId: "oar-t3", execution: { runtime: "acp", provider: "acp:doubao", modelId: "doubao-seed-code" } },
  ];
  const ws = createFakeTeamWs({});
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      ...ws.network,
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos,
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/records*": emptyRecords,
      "GET *api/oar/sessions/*/events*": sse,
    },
  });
  await app.waitFor("started-task-t3");
  expect(app.shows("task-agent-claude")).toBe(true);
  expect(app.shows("task-agent-codex")).toBe(true);
  expect(app.shows("task-agent-acp-doubao")).toBe(true);
  await app.press("started-task-t3");
  await app.waitFor("task-thread-tab-t3");
  expect(app.shows("right-pill-task-thread")).toBe(true);
  await app.waitFor("text:doubao-seed-code");
  try {
    await app.screenshot("dist/nsh-screenshots/doubao-task-marks.png");
  } catch {
  }
});
