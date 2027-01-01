import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

function rec(sessionId: string, seq: number, kind: string, payload: Record<string, unknown>) {
  return {
    id: `${sessionId}-${seq}`,
    sessionId,
    globalSeq: seq,
    epoch: 1,
    seq,
    kind,
    payload,
    createdAt: seq * 1000,
  };
}

function sse() {
  return {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: ": keep-alive\n\n",
  };
}

test("ConversationPane Worker view and Worker helper view both show scroll-to-latest when scrolled up", async () => {
  const longText = Array.from(
    { length: 24 },
    (_, i) => `Worker helper paragraph ${i + 1}: verifying scroll-to-latest parity across full-pane Worker and helper thread views.`,
  ).join("\n\n");

  const helper = {
    id: "helper-scroll-123456",
    parentSessionId: "oar-worker-scroll",
    kind: "helper",
    runtime: "pi",
    status: "completed",
  };

  const bootstrapBody = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "zh" },
    projects: [],
    todos: [
      {
        id: "t-worker-scroll",
        title: "Worker Scroll Parity",
        projectId: null,
        section: "working",
        phase: "done",
        seqNum: 12,
        oarSessionId: "oar-worker-scroll",
      },
    ],
    machines: [],
    chiefThreads: [{ id: "c1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "c1" },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: "https://cairn.test", hostUrl: "https://cairn.test", data: bootstrapBody }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "worker", todoId: "t-worker-scroll", projectId: null },
      }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [],
          todos: [
            {
              id: "t-worker-scroll",
              title: "Worker Scroll Parity",
              projectId: null,
              section: "working",
              phase: "done",
              seqNum: 12,
              oarSessionId: "oar-worker-scroll",
            },
          ],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Coordinator" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/t-worker-scroll": {
        status: 200,
        body: {
          id: "t-worker-scroll",
          title: "Worker Scroll Parity",
          spec: "Verify scroll-to-latest button in Worker and helper views",
          oarSessionId: "oar-worker-scroll",
        },
      },
      "GET *api/oar/sessions?kind=helper*": {
        status: 200,
        body: { sessions: [helper] },
      },
      "GET *api/oar/sessions/oar-worker-scroll/records*": {
        status: 200,
        body: {
          records: [
            rec("oar-worker-scroll", 1, "user", { text: "Run long worker output." }),
            rec("oar-worker-scroll", 2, "assistant", { text: longText }),
            rec("oar-worker-scroll", 3, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 3,
          nextBeforeSeq: null,
        },
      },
      "GET *api/oar/sessions/oar-worker-scroll/events*": sse(),
      "GET *api/oar/sessions/helper-scroll-123456/records*": {
        status: 200,
        body: {
          records: [
            rec(helper.id, 1, "user", { text: "Inspect helper logs." }),
            rec(helper.id, 2, "assistant", { text: longText }),
            rec(helper.id, 3, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 3,
          nextBeforeSeq: null,
        },
      },
      "GET *api/oar/sessions/helper-scroll-123456/events*": sse(),
    },
  });

  await app.waitFor("conversation-scroll");
  await app.waitFor("text:Worker helper paragraph 24: verifying scroll-to-latest parity across full-pane Worker and helper thread views.");
  await app.scroll("conversation-scroll", 4000);
  await app.waitUntil(() => !app.shows("scroll-to-latest"));
  await app.scroll("conversation-scroll", -350);
  await app.waitFor("scroll-to-latest");
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.screenshot(`${shotDir}/01-worker-full-pane-scroll-to-latest.png`).catch(() => undefined);
  await app.press("scroll-to-latest");
  await app.waitUntil(() => !app.shows("scroll-to-latest"));

  await app.waitFor("show-helpers");
  await app.press("show-helpers");
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem("pi · 已完成 · 123456");
  await app.waitFor("text:Inspect helper logs.");
  await app.scroll("conversation-scroll", 4000);
  await app.wait(200);
  await app.scroll("conversation-scroll", -350);
  await app.waitFor("scroll-to-latest", { timeout: 2500 });
  await app.screenshot(`${shotDir}/02-worker-helper-scroll-to-latest.png`).catch(() => undefined);
  await app.press("scroll-to-latest");
  await app.waitUntil(() => !app.shows("scroll-to-latest"));
});
