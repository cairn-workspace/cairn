import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { foldRecords } from "../../../../packages/shared/src/protocol/stream-fold";
import { open } from "../open-app";

const AT = 1_790_000_000_000;
const SESSION = "oar-history";

const record = (seq: number, kind: OarStreamRecord["kind"], payload: Record<string, unknown>) => ({
  sessionId: SESSION, runEpoch: 1, oarSeq: seq, globalSeq: seq, at: AT + seq * 400, kind, payload,
});

/** One question with its answer, then a second one on which the task has been thinking for 5200 fragments. */
const STREAM = (() => {
  let seq = 0;
  const next = (kind: OarStreamRecord["kind"], payload: Record<string, unknown>) => record(++seq, kind, payload);
  return [
    next("user", { control: "prompt", text: "先看看登录为什么会掉线" }),
    next("tool", { callId: "c1", tool: "read_file", stage: "ended", result: "ok", input: { path: "src/session.ts" }, output: "ok" }),
    next("assistant", { text: "登录会话在刷新时被清空，已经改好。" }),
    next("user", { control: "prompt", text: "再把导出也一起看一下" }),
    ...Array.from({ length: 5200 }, (_, n) => next("thinking", { text: `第 ${n} 步，` })),
  ];
})();

test("a task opens with its earlier turns, and shows them at once when it is opened again", async () => {
  const asked: string[] = [];
  let answerAfterMs = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "m1", role: "user", content: "登录会掉线，导出也没反应。", createdAt: AT - 9_000 },
            { id: "m2", role: "assistant", content: "已交给一个任务去查。", createdAt: AT - 8_000 },
            { id: "m3", role: "assistant", createdAt: AT - 7_000, content: { kind: "toolcall", call: { id: "d1", name: "dispatch_task", arguments: { title: "登录掉线与导出" }, result: { id: "t1" }, startedAt: AT - 7_001, endedAt: AT - 7_000 } } },
          ],
        },
      },
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "t",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: [
            { id: "t1", title: "登录掉线与导出", projectId: "p1", section: "running", phase: "building", seqNum: 12, oarSessionId: SESSION,
              execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" } },
          ],
          machines: [{ id: "m1", name: "MacBook Air", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      [`GET *api/oar/sessions/${SESSION}/records*`]: (request: { url: string }) => {
        asked.push(request.url);
        // A server of this version joins fragments; one before it sends its last 5000 records.
        const folded = request.url.includes("fold=1") ? foldRecords(STREAM) : STREAM.slice(-5000);
        return {
          status: 200,
          body: { records: folded, nextBeforeSeq: null, latestGlobalSeq: STREAM.length, summary: {} },
          delay: answerAfterMs,
        };
      },
      [`GET *api/oar/sessions/${SESSION}`]: { status: 200, body: { id: SESSION, status: "running", queuedInputs: [] } },
      "GET *api/oar/sessions?*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/events*": {
        status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true,
      },
    },
  });
  const shoot = (name: string) => app.screenshot(`dist/nsh-screenshots/${name}.png`).catch(() => undefined);

  const shown = () => app.texts().join(" ");
  await app.waitFor("started-task-t1", { timeout: 10_000 });
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1", { timeout: 10_000 });
  await app.waitUntil(() => shown().includes("再把导出也一起看一下"), { timeout: 10_000 });
  expect(shown()).toContain("先看看登录为什么会掉线");
  expect(shown()).toContain("登录会话在刷新时被清空，已经改好。");
  expect(asked[0]).toContain("fold=1");
  await shoot("task-history-first-open");

  answerAfterMs = 20_000;
  const before = asked.length;
  await app.press("label:关闭 登录掉线与导出");
  await app.waitFor("started-task-t1", { timeout: 10_000 });
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1", { timeout: 10_000 });
  // The request for its records is still open here.
  expect(asked.length).toBeGreaterThan(before);
  expect(shown()).toContain("登录会话在刷新时被清空，已经改好。");
  await shoot("task-history-opened-again");
});
