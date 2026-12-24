import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const PROJECTS = [
  { id: "p-shop", name: "小店" },
  { id: "p-site", name: "官网" },
];

const DISPATCHED = {
  id: "call-t1", role: "assistant", createdAt: 1000,
  content: { kind: "toolcall", call: { id: "call-t1", name: "dispatch_task", arguments: { title: "写更新日志" }, result: { id: "t1" }, startedAt: 100, endedAt: 1000 } },
};

async function start(todo: Record<string, unknown>) {
  let projectId = "p-shop";
  const asked: unknown[] = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: PROJECTS, machines: [],
          todos: [{ id: "t1", title: "写更新日志", section: "up_next", projectId, ...todo }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }], coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      }),
      "PATCH *api/todos/t1": (request) => {
        const body = JSON.parse(request.body as string) as { projectId: string };
        asked.push(body);
        projectId = body.projectId;
        return { status: 200, body: {} };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [DISPATCHED] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("started-task-t1");
  await app.rightClick("started-task-t1");
  await app.waitUntil(() => app.menu() !== null);
  return { app, asked };
}

test("a task that has not started can be moved to another project", async () => {
  const { app, asked } = await start({ phase: "todo" });
  await app.chooseMenuItem("移到项目 > 官网");
  await app.waitUntil(() => app.shows("已移到「官网」"));
  expect(asked).toEqual([{ projectId: "p-site" }]);
});

test("a task that has started stays where its files are", async () => {
  const { app } = await start({ phase: "building" });
  expect(app.menu()?.some((item) => item.label === "移到项目")).toBe(false);
  expect(app.menu()?.some((item) => item.label === "重命名…")).toBe(true);
});
