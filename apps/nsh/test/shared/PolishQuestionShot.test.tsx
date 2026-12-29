import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

test("renders unified QuestionPanel CardActionPill screenshot", async () => {
  const card = {
    kind: "ask_user_question",
    requestId: "ask-1",
    status: "pending",
    answers: null,
    questions: [
      {
        header: "渠道",
        question: "这次发布走哪个渠道？",
        options: [
          { label: "稳定版", recommended: true },
          { label: "测试版", description: "先观察一天" },
        ],
      },
    ],
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "dark" },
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
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: { messages: [{ id: "ask-1", role: "assistant", content: JSON.stringify(card), createdAt: 1 }] },
      },
    },
  });
  await app.waitFor("question-panel");
  await new Promise((r) => setTimeout(r, 300));
  await maybeShoot(app, "pr2-question-card");
});
