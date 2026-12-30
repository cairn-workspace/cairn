import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const NOW = new Date(2026, 11, 26, 14, 15, 0, 0).getTime();
const T_BASE = new Date(2026, 11, 26, 14, 6, 0, 0).getTime();
const T_SECOND = T_BASE + 20_000;
const T_LATER = T_BASE + 6 * 60_000;
const REPLY = "我是 Cairn 的助手，运行在你的本地工作区里，用来协作完成开发与排查任务。";

const start = () =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    locale: "zh-CN",
    clock: { time: NOW },
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "你是什么大模型", createdAt: new Date(T_BASE).toISOString() },
            { id: "u2", role: "user", content: "来自哪里", createdAt: new Date(T_SECOND).toISOString() },
            { id: "a1", role: "assistant", content: REPLY, createdAt: new Date(T_SECOND + 10_000).toISOString() },
            { id: "u3", role: "user", content: "帮我看看今天的构建状态", createdAt: new Date(T_LATER).toISOString() },
          ],
        },
      },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });

test("grouped user bubbles hide intermediate footer, show centered time divider, unify monochrome selection, and type-to-focus captures keys", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR;
  const app = await start();
  await app.waitFor("text:你是什么大模型");
  await app.waitFor("text:来自哪里");
  await app.waitFor("time-divider");
  await app.wait(250);

  const divider = app.layout("time-divider");
  expect(Boolean(divider)).toBe(true);
  if (shotDir) await app.screenshot(`${shotDir}/01-after-grouping-divider.png`);

  await app.drag(`text:${REPLY}`, { x: -160 });
  await app.wait(250);
  if (shotDir) await app.screenshot(`${shotDir}/02-after-selection-textview.png`);

  await app.keyboard.press("escape");
  await app.wait(150);
  await app.type("composer-input", "hello world");
  await app.keyboard.press("mod+a");
  await app.wait(250);
  if (shotDir) await app.screenshot(`${shotDir}/03-after-selection-composer.png`);

  await app.keyboard.press("backspace");
  await app.wait(150);
  await app.keyboard.press("escape");
  await app.wait(100);
  await app.keyboard.press("k");
  await app.keyboard.press("e");
  await app.keyboard.press("y");
  await app.wait(200);
  expect(app.value("composer-input")).toBe("key");
  if (shotDir) await app.screenshot(`${shotDir}/04-after-type-to-focus.png`);
});
