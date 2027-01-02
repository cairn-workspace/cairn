import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";
import { richTimelineFixture } from "./rich-timeline-fixture";

const OWN = "帮我看看侧栏的间距是不是太挤了";
const FIRST = "侧栏标题和列表之间现在是八个点，标题更清楚了。";
const SECOND = "图标和文字的中线差了一个点，已经对齐。";
const TASK_OWN = "顺便看看深色模式下的边框";
const TASK_REPLY = "深色模式的边框已经换成半透明白色。";

const record = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId: "oar-t1",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: globalSeq * 1000,
  kind,
  payload,
});

const start = () =>
  open("../../App.tsx", {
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
          todos: [
            {
              id: "t1",
              title: "整理侧栏",
              projectId: "p1",
              section: "needs_input",
              phase: "waiting",
              seqNum: 12,
              oarSessionId: "oar-t1",
              sourceRef: "chief:c1",
              execution: { runtime: "anthropic", modelId: "claude-sonnet-4-6", machineId: "m1" },
            },
          ],
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true, capabilities: {} }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: OWN, createdAt: 3000 },
            {
              id: "d1",
              role: "assistant",
              content: {
                kind: "toolcall",
                call: {
                  id: "d1",
                  name: "dispatch_task",
                  arguments: { title: "整理侧栏" },
                  result: { id: "t1" },
                  startedAt: 3100,
                  endedAt: 3200,
                },
              },
              createdAt: 3200,
            },
            { id: "a1", role: "assistant", content: `${FIRST}\n\n${SECOND}`, createdAt: 4000 },
          ],
        },
      },
      "GET *api/oar/sessions/oar-t1/records*": {
        status: 200,
        body: {
          records: [
            record(1, "user", { text: TASK_OWN }),
            record(2, "assistant", { text: TASK_REPLY }),
          ],
          summary: {},
          latestGlobalSeq: 2,
        },
      },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

test("selected words stay marked in a reply and in one's own message, with the Coordinator and with a worker", async () => {
  const app = await start();
  await app.waitFor(`text:${FIRST}`);
  await app.press("started-task-t1");
  await app.waitFor(`text:${TASK_REPLY}`);
  await app.wait(600);

  for (const [name, words, box] of [
    ["coordinator-reply", FIRST, "selection-comment-input"],
    ["coordinator-own", OWN, "selection-comment-input"],
    ["worker-reply", TASK_REPLY, "task-thread-selection-comment-input"],
    ["worker-own", TASK_OWN, "task-thread-selection-comment-input"],
    ["worker-own-again", TASK_OWN, "task-thread-selection-comment-input"],
  ] as const) {
    await app.drag(`text:${words}`, { x: -290 });
    await app.waitFor(box);
    await app.wait(300);
    await app.keyboard.press("a");
    await app.waitUntil(() => app.value(box) === "a");
    await captureStep(app, `selection-${name}`, { settleFrames: 0 });
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows(box));
  }
  expect(app.shows("composer-quote")).toBe(false);
});

test("a full timeline opens the reply box for a reply of the Coordinator and of a worker", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: { ...richTimelineFixture.network },
  });
  const reply = richTimelineFixture.coordinatorMessages.at(-1)!.content;
  await app.waitFor(`text:${reply}`);
  await app.press("worker-row-t1");
  const workerReply = "ConversationSurface rendered cleanly for Worker mode with rich timeline states.";
  await app.waitFor(`text:${workerReply}`);
  await app.wait(600);
  for (const [words, box] of [
    [reply, "selection-comment-input"],
    [workerReply, "task-thread-selection-comment-input"],
  ] as const) {
    await app.drag(`text:${words}`, { x: -290 });
    await app.waitFor(box);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows(box));
  }
});
