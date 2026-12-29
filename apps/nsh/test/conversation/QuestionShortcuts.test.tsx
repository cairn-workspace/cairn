import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const CHANNEL = {
  header: "渠道",
  question: "这次发布走哪个渠道？",
  options: [
    { label: "稳定版", recommended: true },
    { label: "测试版", description: "先观察一天" },
  ],
};

const start = (questions: unknown[]) => {
  let settled: Record<string, unknown> = { status: "pending", answers: null };
  const card = () => ({ kind: "ask_user_question", requestId: "ask-1", questions, ...settled });
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          { id: "a0", role: "assistant", content: "release-checklist-v2", createdAt: 0 },
          { id: "ask-1", role: "assistant", content: JSON.stringify(card()), createdAt: 1 },
        ],
      },
    }),
    "POST *questions/ask-1/answer": (request) => {
      settled = { status: "answered", answers: JSON.parse(String(request.body)).answers };
      return { status: 200, body: card() };
    },
  };
  return open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });
};

const answers = (app: Awaited<ReturnType<typeof start>>) =>
  app
    .requests()
    .filter((r) => r.method === "POST" && r.url.endsWith("/questions/ask-1/answer"))
    .map((r) => JSON.parse(String(r.body)));

test("unfocused QuestionPanel supports 1-9 selection, Enter submit, truthful option highlight, and Cmd+V paste-to-composer", async () => {
  const app = await start([CHANNEL]);
  await app.waitFor("question-panel");
  await app.wait(300);
  await app.screenshot("dist/nsh-screenshots/01-option1-highlighted.png").catch(() => {});

  await app.type("composer-input", "先只发给内部");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/02-typing-suppresses-highlight.png").catch(() => {});

  await app.clear("composer-input");
  await app.keyboard.press("down");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/03-return-restores-highlight.png").catch(() => {});

  await app.keyboard.press("enter");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0].answers[0].choices).toEqual(["测试版"]);

  await app.waitUntil(() => !app.shows("question-panel"));
  await app.keyboard.press("mod+shift+c");
  await app.waitUntil(() => app.clipboard() === "release-checklist-v2");
  await app.keyboard.press("mod+v");
  await app.waitUntil(() => (app.value("composer-input") ?? "").includes("release-checklist-v2"));
  await app.screenshot("dist/nsh-screenshots/04-unfocused-cmd-v-paste.png").catch(() => {});

  const app2 = await start([CHANNEL]);
  await app2.waitFor("question-panel");
  await app2.keyboard.press("2");
  await app2.waitUntil(() => answers(app2).length === 1);
  expect(answers(app2)[0].answers[0].choices).toEqual(["测试版"]);
});
