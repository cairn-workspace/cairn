import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, result: unknown, at: number) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at } }, at);
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId, runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1_790_000_000_000 + globalSeq * 1000, kind, payload,
});
const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200,
  body: { records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 },
});
const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

test("TaskThreadTab surfaces persistent InlineError on send failure and recovers via Retry", async () => {
  let sendCalls = 0;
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
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos: [
            {
              id: "t1",
              title: "Fix login redirect",
              projectId: "p1",
              section: "working",
              phase: "building",
              seqNum: 12,
              oarSessionId: "oar-t1",
              execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
            },
          ],
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            say("m1", "user", "Fix the OAuth redirect issue.", 1_790_000_001_000),
            say("m2", "assistant", "Dispatched task to fix OAuth redirect.", 1_790_000_002_000),
            made("d1", { id: "t1" }, 1_790_000_003_000),
          ],
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1/records*": page(
        rec("oar-t1", 1, "user", { text: "Investigate callback redirect bug." }),
        rec("oar-t1", 2, "assistant", { text: "Located missing returnUrl parameter." }),
      ),
      "GET *api/oar/sessions/*/events*": sse(),
      "POST *api/oar/sessions/oar-t1/input": () => {
        sendCalls += 1;
        if (sendCalls === 1) {
          return { status: 422, body: { error: "Task thread input rejected" } };
        }
        return { status: 200, body: { ok: true, accepted: true } };
      },
    },
  });

  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("task-thread-composer-input");

  await app.type("task-thread-composer-input", "Please add a unit test too");
  const layoutTargets = {
    siblingTestIds: ["task-thread-composer-bar", "task-thread-tab-t1"],
    actionButtonTestIds: ["task-thread-composer-input"],
  };
  await assertStableAcrossTransition(app, layoutTargets, async () => {
    await app.press("task-thread-send-btn");
    await app.waitFor("task-thread-send-error");
  });
  expect(app.shows("task-thread-send-error-retry")).toBe(true);
  expect(app.shows("task-thread-send-error-dismiss")).toBe(true);
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.screenshot(`${captureDir}/01-task-thread-inline-error.png`).catch(() => undefined);
  if (process.env.NSH_RECORD_HOLD_MS) await new Promise((r) => setTimeout(r, Number(process.env.NSH_RECORD_HOLD_MS)));

  await assertStableAcrossTransition(app, layoutTargets, async () => {
    await app.press("task-thread-send-error-retry");
    await app.waitUntil(() => !app.shows("task-thread-send-error"));
  });
  expect(sendCalls).toBe(2);
  await app.screenshot(`${captureDir}/02-task-thread-retry-recovered.png`).catch(() => undefined);
});
