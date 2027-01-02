import { expect, test } from "nsh/test";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const todo = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id,
  title,
  projectId: "p1",
  section: "needs_input",
  phase: "needs_input",
  seqNum: 1,
  oarSessionId: `oar-${id}`,
  execution: { runtime: "claude" },
  ...over,
});

const say = (id: string, role: string, content: unknown, at: number) => ({
  id,
  role,
  content,
  createdAt: at,
});

const made = (id: string, result: unknown, at: number) =>
  say(
    id,
    "assistant",
    {
      kind: "toolcall",
      call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at },
    },
    at,
  );

test("needs-answer and result-ready signs share the same ring, stroke, and strength in the task list", async () => {
  const ws = createFakeTeamWs({});
  const messages = [
    say("u", "user", "Check task signs", 1000),
    say("a", "assistant", "Started two tasks.", 2000),
    made("d1", { id: "t1" }, 3000),
    made("d2", { id: "t2" }, 4000),
  ];
  const todos = [
    todo("t1", "Needs an answer"),
    todo("t2", "Done, look at the result", { mode: "lookup" }),
  ];
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      ...ws.network,
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos,
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages } },
    },
  });
  await app.waitFor("started-task-t2");
  await app.press("right-toggle-btn");
  await app.waitFor("task-row-t2");
  expect(app.shows("task-help")).toBe(true);
  expect(app.shows("task-check-circle")).toBe(true);
  const helpBox = app.layout("task-state-t1")!;
  const checkBox = app.layout("task-state-t2")!;
  expect([helpBox.width, helpBox.height]).toEqual([checkBox.width, checkBox.height]);
  expect(helpBox.width).toBe(16);
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.screenshot(`${shotDir}/9381-task-signs-parity.png`).catch(() => undefined);
});
