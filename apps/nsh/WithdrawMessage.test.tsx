import { expect, type StubResponse, test } from "nsh/test";
import { open } from "./test/open-app";

const say = (id: string, role: string, content: string, at: number) => ({ id, role, content, createdAt: at });
const SENT = [
  say("u1", "user", "先看看发布流程", 1),
  say("u2", "user", "等等，先别发布\n\n![a.png](attachment:team-demo/a.png)", 2),
];

async function start(answer: StubResponse) {
  let pending = [{ messageId: "u2", state: "queued" }];
  let talk = SENT;
  let asked = 0;
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator", pending }], coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      }),
      "GET *api/conversations/*": () => ({ status: 200, body: { messages: talk, activeRun: { phase: "chief" } } }),
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "DELETE *api/teams/team-demo/chief/threads/coord-1/messages/u2": () => {
        asked += 1;
        pending = [];
        if (answer.status === 200) talk = SENT.slice(0, 1);
        return answer;
      },
    },
  });
  await app.waitFor("withdraw-message");
  return { app, asked: () => asked };
}

test("a message that was not read yet can be taken back into the message box, with its picture", async () => {
  const { app, asked } = await start({ status: 200, body: { ok: true } });
  expect(app.count("waiting-message")).toBe(1);
  await app.type("composer-input", "补一句");
  await app.press("withdraw-message");
  await app.waitUntil(() => !app.shows("waiting-message"));
  expect(asked()).toBe(1);
  expect(app.count("user-bubble")).toBe(1);
  expect(app.value("composer-input")).toBe("等等，先别发布\n\n补一句");
  expect(app.shows("pending-attachments")).toBe(true);
});

test("a message read in the meantime stays and says why", async () => {
  const { app } = await start({ status: 409, body: { error: "already read", code: "chief-message-read" } });
  await app.press("withdraw-message");
  await app.waitUntil(() => app.texts().some((t) => t.includes("已经读到了，不能撤回")));
  expect(app.count("user-bubble")).toBe(2);
  expect(app.value("composer-input")).toBe("");
  await app.waitUntil(() => !app.shows("waiting-message"));
});
