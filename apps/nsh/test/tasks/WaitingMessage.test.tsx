import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const T0 = Date.now() - 20 * 60_000;
const RESUMES = Date.now() + 2.8 * 3_600_000;
const QUOTA = "Individual quota reached. Resets in 2h48m19s.";
const rec = (seq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId: "s1",
  runEpoch: 1,
  oarSeq: seq,
  globalSeq: seq,
  at: T0 + seq * 4000,
  kind,
  payload,
});

/** A task parked on quota; the server keeps every message waiting, as it does while no account can run it. */
async function parkedTask() {
  let waiting: { clientMessageId: string; text: string; at: number }[] = [];
  const session = () => ({
    session: { id: "s1", runtime: "antigravity", status: "rate_limited", machineId: "m1", queuedInputs: waiting },
  });
  const net = {
    "GET *api/oar/sessions/s1/records*": {
      status: 200,
      body: {
        records: [
          rec(1, "user", { text: "Clean up the unused fields", origin: "user", clientMessageId: "nsh-0" }),
          rec(2, "assistant", { text: "The first one is gone." }),
          rec(3, "error", { event: "turn_ended", outcome: "failed", failure: "quota", reason: QUOTA }),
        ],
        summary: {},
        latestGlobalSeq: 3,
      },
    },
    "GET *api/oar/sessions/s1": () => ({ status: 200, body: session() }),
    "GET *api/oar/sessions/s1/events*": {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: ": open\n\n",
      parts: [],
      open: true,
    },
    "POST *api/oar/sessions/s1/input": (request: { body?: unknown }) => {
      const sent = JSON.parse(String(request.body)) as { text: string; clientMessageId: string };
      if (!waiting.some((w) => w.clientMessageId === sent.clientMessageId)) {
        waiting = [...waiting, { clientMessageId: sent.clientMessageId, text: sent.text, at: Date.now() }];
      }
      return { status: 200, body: { ok: true, queued: true } };
    },
    "DELETE *api/oar/sessions/s1/input/*": () => {
      waiting = [];
      return { status: 200, body: { ok: true } };
    },
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1360,
    height: 900,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.LANGUAGE]: "zh-CN" },
    network: {
      ...createFakeTeamWs(net).network,
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          todos: [
            {
              id: "t1",
              title: "Unused fields",
              projectId: "p1",
              phase: "building",
              section: "working",
              sourceRef: "chief:c1",
              oarSessionId: "s1",
              execution: { runtime: "antigravity", machineId: "m1" },
              quotaWait: { kind: "quota", providerId: "antigravity", probeAt: RESUMES, userResumeAt: RESUMES },
            },
          ],
          machines: [{ id: "m1", name: "Mac", online: true, capabilities: {} }],
          chiefThreads: [{ id: "c1", projectId: null, title: "cairn" }],
          coordinatorChief: { threadId: "c1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...net,
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("The first one is gone.");
  return app;
}

test("a message to a task without quota is shown as waiting, and Send now says why it stays", async () => {
  const app = await parkedTask();
  await app.type("task-thread-composer-input", "继续");
  await app.press("task-thread-send-btn");
  await app.waitFor("立即发送");
  expect(app.texts().filter((text) => text === "继续")).toHaveLength(1);
  await app.press("立即发送");
  await app.waitFor("额度还没恢复，恢复后会自动发出");
  await app.waitFor("立即发送");
  expect(app.texts().filter((text) => text === "继续")).toHaveLength(1);
});

test("a task without quota has nothing to stop", async () => {
  const app = await parkedTask();
  expect(app.shows("task-thread-stop-btn")).toBe(false);
});
