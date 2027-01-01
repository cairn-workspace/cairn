import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const QUESTION = "截图都齐了。<mark>要不要把 PR 合并到 main？</mark>";
const card = {
  kind: "ask_user_question",
  requestId: "ask-mark",
  status: "pending",
  answers: null,
  questions: [{ header: "合并", question: QUESTION, options: [{ label: "合并", recommended: true }, { label: "先不合" }] }],
  attachments: [],
};

test("a question shows its words, not the mark tags around them", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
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
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "截图好了吗？", createdAt: Date.now() - 60_000 },
            { id: "q1", role: "assistant", content: JSON.stringify(card), createdAt: Date.now() - 50_000 },
          ],
        },
      },
    },
  });
  await app.waitFor("suggested-question");
  await app.screenshot("dist/nsh-screenshots/question-marks.png").catch(() => undefined);
  expect(app.texts().join("\n")).toContain("要不要把 PR 合并到 main？");
  expect(app.texts().join("\n")).not.toContain("mark>");
});
