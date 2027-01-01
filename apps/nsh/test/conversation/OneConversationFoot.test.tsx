import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { richTimelineFixture } from "./rich-timeline-fixture";

const at = richTimelineFixture.now;
const question = {
  kind: "ask_user_question", requestId: "ask-open", status: "pending", answers: [], attachments: [],
  questions: [{ header: "时间", question: "什么时候发布？", multiSelect: false, options: [{ label: "今天发" }, { label: "明天发" }] }],
};
const messages = [
  ...richTimelineFixture.coordinatorMessages,
  { id: "q1", role: "assistant", content: question, createdAt: at + 1 },
  { id: "u1", role: "user", content: "先说说检查结果", createdAt: at + 2 },
  { id: "a1", role: "assistant", content: "检查都通过了。", createdAt: at + 3 },
  { id: "quick-replies-s1", role: "system", content: { kind: "quick_replies", stepId: "s1", replies: ["看看详情", "继续"] }, createdAt: at + 4 },
];

test("Command-Return answers the open question and sends nothing else", async () => {
  const posts: string[] = [];
  const post = (req: { url: string }) => {
    posts.push(req.url.replace(/^.*\/api\//, ""));
    return { status: 200, body: { ok: true } };
  };
  const app = await open("../../App.tsx", {
    platform: "macos", width: 1100, height: 820,
    network: {
      "GET *api/bootstrap": { status: 200, body: {
        teamId: "team-demo", user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
        projects: [], todos: [], machines: [], chiefThreads: [{ id: "c1", title: "Coordinator" }], coordinatorChief: { threadId: "c1", chief: {} },
      } },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "POST *api/conversations/*": post,
      "POST *api/teams/*": post,
    },
  });
  await app.waitFor("检查都通过了。");
  await app.waitFor("今天发");
  await new Promise((r) => setTimeout(r, 900));
  expect(app.shows("看看详情")).toBe(false);
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => posts.some((url) => url.includes("ask-open")));
  expect(posts.filter((url) => url.endsWith("/messages"))).toEqual([]);
});
