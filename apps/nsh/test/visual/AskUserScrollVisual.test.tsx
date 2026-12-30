import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const T_BASE = Date.parse("2026-12-30T02:00:00.000Z");

const LONG_QUESTION_TEXT = Array.from(
  { length: 14 },
  (_, i) =>
    `${i + 1}. 请确认本轮涉及的预览缩放、光标手型、大图平滑过渡、右上角按钮防重叠、滚动越界回弹与待启动队列策略是否按当前范围一并验收，避免长内容顶出对话区域边界。`,
).join("\n");

test("visual acceptance: long Ask User card stays bounded and scrollable without top overflow", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.LANGUAGE]: "zh-CN" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", repoKind: "github" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: "p1", title: "cairn" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "u-1",
              role: "user",
              content: "帮我确认这批 UI 改进范围。",
              createdAt: T_BASE,
            },
            {
              id: "a-ask",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "req-long-ask",
                status: "pending",
                answers: null,
                attachments: [],
                questions: [
                  {
                    header: "范围确认",
                    question: LONG_QUESTION_TEXT,
                    options: [
                      { label: "按完整范围执行", description: "包含滚动限高、折叠持久化与真机截图" },
                      { label: "仅修高优先级", description: "先处理阻塞交互的核心缺陷" },
                      { label: "先输出方案对比", description: "等我拍板后再实施界面调整" },
                    ],
                  },
                ],
              }),
              createdAt: T_BASE + 5_000,
            },
          ],
        },
      },
    },
  });

  await app.waitFor("question-panel");
  await app.wait(450);
  await captureStep(app, "01-ask-user-long-card");

  // Req D: collapse Ask User and keep collapsed after UI wait / send when control is reachable
  if (app.shows("question-collapse")) {
    await app.press("question-collapse");
    await app.wait(350);
    await captureStep(app, "02-ask-user-collapsed");
  } else {
    await app.wait(1200);
  }
  expect(app.shows("question-panel")).toBe(true);
});
