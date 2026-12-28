import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { setLocale } from "./src/i18n";

test("open helper stubs coordinator sessions so omitted routes never toast stepsLoadFailed", async () => {
  setLocale("zh-CN");
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("Coordinator");
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(app.texts().join(" ")).not.toContain("读取主对话的步骤失败");
});
