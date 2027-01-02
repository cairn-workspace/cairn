import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = "dist/nsh-screenshots";
const USER_LONG =
  "这是一条用户自己发出的长消息，用于验证划词选中自己消息中的任意片段时也能弹出回复框并保留选区标记，且右键整条引用不会被截断。";
const REPLY_LONG =
  "这是一段助手回复文字，它写得足够长，选中其中一段文字弹出回复框时，被选中的文字会一直保持高亮标记直到回复框关闭。";

test("selected reply and own message words stay marked until the reply box closes by Escape, press outside, or send", async () => {
  const sent: { content: string }[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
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
            { id: "u0", role: "user", content: "上面留一点空间。" },
            { id: "a0", role: "assistant", content: "更早的回复，用来把下面的消息顶到合适的位置。\n\n第二段上下文。" },
            { id: "u1", role: "user", content: USER_LONG },
            { id: "a1", role: "assistant", content: REPLY_LONG },
          ],
        },
      },
      "POST *api/conversations/*/messages": (req) => {
        sent.push(JSON.parse(String(req.body)));
        return { status: 201, body: {} };
      },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });

  const box = "selection-comment-input";
  await app.waitFor(`text:${REPLY_LONG}`);
  await app.wait(400);

  await app.drag(`text:${REPLY_LONG}`, { x: -260 });
  await app.waitUntil(() => app.shows(box));
  await app.wait(300);
  await app.screenshot(`${SHOT_DIR}/01-reply-selection-marked.png`).catch(() => undefined);

  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows(box));
  await app.wait(200);
  await app.screenshot(`${SHOT_DIR}/02-reply-mark-cleared-escape.png`).catch(() => undefined);

  await app.drag(`text:${USER_LONG}`, { x: -240 });
  await app.waitUntil(() => app.shows(box));
  await app.wait(300);
  await app.screenshot(`${SHOT_DIR}/03-user-selection-marked.png`).catch(() => undefined);

  await app.press("composer-input");
  await app.waitUntil(() => !app.shows(box));

  await app.drag(`text:${USER_LONG}`, { x: -240 });
  await app.waitUntil(() => app.shows(box));
  await app.wait(300);
  await app.type(box, "补充一下");
  await app.press("selection-comment-send");
  await app.waitUntil(() => sent.length === 1);
  await app.waitUntil(() => !app.shows(box));
  expect(sent[0]?.content.startsWith("> ")).toBe(true);
  expect(sent[0]?.content.endsWith("\n\n补充一下")).toBe(true);
  await app.wait(200);
  await app.screenshot(`${SHOT_DIR}/04-user-mark-cleared-send.png`).catch(() => undefined);
});
