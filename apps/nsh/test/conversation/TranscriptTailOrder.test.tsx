import { expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

async function capture(app: { screenshot: (path: string) => Promise<Uint8Array> }, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
    void 0;
  }
}

const NOW = 1_766_900_000_000;

const BASE_MESSAGES = [
  {
    id: "m-user-1",
    conversationId: "coord-1",
    role: "user",
    content: "帮我检查刚才的 PR 进展",
    createdAt: new Date(NOW - 60_000).toISOString(),
  },
  {
    id: "m-asst-1",
    conversationId: "coord-1",
    role: "assistant",
    content: "主对话的排查已经完成，接下来你想先看哪一步？",
    createdAt: new Date(NOW - 30_000).toISOString(),
  },
  {
    id: "quick-replies-step-1",
    conversationId: "coord-1",
    role: "system",
    content: JSON.stringify({
      kind: "quick_replies",
      stepId: "step-1",
      replies: ["继续合并", "先看测试详情"],
    }),
    createdAt: new Date(NOW - 29_000).toISOString(),
  },
];

const HOLDING_STATE = {
  heldCount: 1,
  todoIds: ["t-merge"],
  doneCount: 1,
  failedCount: 0,
  stillWorkingCount: 0,
  needsYouCount: 0,
  reason: "active_chat",
  heldSince: NOW - 20_000,
  flushAt: null,
  presence: "active",
  events: [
    {
      todoId: "t-merge",
      title: "修复 Safari 登录按钮",
      status: "completed",
      detail: "PR 已合并并通过回归测试",
      receivedAt: NOW - 10_000,
    },
  ],
};

test("held updates leave no row under the suggested answers", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "GET *api/conversations/coord-1/messages*": {
        status: 200,
        body: {
          messages: BASE_MESSAGES,
          holdingUpdates: HOLDING_STATE,
        },
      },
    },
  });

  await app.waitFor("quick-replies");
  expect(app.shows("holding-work-trace")).toBe(false);
  await capture(app, "transcript-tail-held");
});

test("held updates leave no row after a long conversation", async () => {
  const fixture = createRichTimelineFixture({ now: NOW });
  const held = { status: 200, body: { messages: fixture.coordinatorMessages, holdingUpdates: HOLDING_STATE } };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...fixture.network,
      "GET *api/conversations/*/messages*": held,
      "GET *api/conversations/*": held,
    },
  });

  await app.waitFor("conversation-surface-main");
  expect(app.texts().join(" ")).toContain("Audit complete across Coordinator and Worker timeline surfaces.");
  expect(app.shows("holding-work-trace")).toBe(false);
  await capture(app, "transcript-tail-held-long");
});
