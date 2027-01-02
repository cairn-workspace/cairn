import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const file = (id: string, label: string) => ({ attachmentId: id, key: `team-demo/${id}.html`, label, ext: "html", mimeType: "text/html" });
const PLAN = file("plan", "上线步骤.html");
const LAYOUT = file("layout", "设置页布局.html");
const sent = (id: string, label: string, createdAt: number) => ({
  id: `worker-attach-${id}`,
  role: "assistant",
  content: `[${label}](attachment:team-demo/${id}.html)`,
  createdAt,
});

test("files on a question stand on the question only", async () => {
  const card = {
    kind: "ask_user_question",
    requestId: "ask-1",
    status: "pending",
    questions: [
      { header: "步骤", question: "上线步骤这样可以吗？", options: [{ label: "可以" }, { label: "先改" }], attachments: [PLAN] },
      { header: "布局", question: "设置页用哪种布局？", options: [{ label: "单列" }, { label: "双列" }], attachments: [LAYOUT] },
    ],
    answers: null,
    attachments: [PLAN, LAYOUT],
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "整理上线步骤和设置页布局", createdAt: 1000 },
            sent("plan", PLAN.label, 2000),
            sent("layout", LAYOUT.label, 2100),
            sent("log", "检查记录.html", 2200),
            { id: "ask-1", role: "assistant", content: JSON.stringify(card), createdAt: 3000 },
          ],
        },
      },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("text:检查记录.html");
  await app.waitFor("question-panel");
  await app.wait(600);
  // The first question shows its page in the card, the second waits in the question's line of the conversation.
  const times = (label: string) => app.texts().filter((text) => text === label).length;
  expect([times(PLAN.label), times(LAYOUT.label), times("检查记录.html")]).toEqual([1, 1, 1]);
});
