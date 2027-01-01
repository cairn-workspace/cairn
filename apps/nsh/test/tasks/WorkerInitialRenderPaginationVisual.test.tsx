import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const BASE_AT = 1_790_000_000_000;

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, result: unknown, at: number) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at } }, at);
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>, at: number) => ({
  sessionId, runEpoch: 1, oarSeq: globalSeq, globalSeq, at, kind, payload,
});

test("initial Worker thread render with hasEarlier hides earlier HTML deliverables and stray workingDirCreated while showing settled files-changed footer", async () => {
  const sid = "oar-t1";
  const tailRecords = [
    rec(sid, 150, "user", { control: "prompt", text: "请顺便把这四个文件的收尾改动也补齐" }, BASE_AT + 200_000),
    rec(sid, 151, "tool", { callId: "e1", tool: "edit_file", stage: "ended", result: "ok", input: { path: "src/a.ts", old_string: "a", new_string: "a2" }, output: "ok" }, BASE_AT + 201_000),
    rec(sid, 152, "tool", { callId: "e2", tool: "edit_file", stage: "ended", result: "ok", input: { path: "src/b.ts", old_string: "b", new_string: "b2" }, output: "ok" }, BASE_AT + 202_000),
    rec(sid, 153, "tool", { callId: "e3", tool: "edit_file", stage: "ended", result: "ok", input: { path: "src/c.ts", old_string: "c", new_string: "c2" }, output: "ok" }, BASE_AT + 203_000),
    rec(sid, 154, "tool", { callId: "e4", tool: "edit_file", stage: "ended", result: "ok", input: { path: "src/d.ts", old_string: "d", new_string: "d2" }, output: "ok" }, BASE_AT + 204_000),
    rec(
      sid,
      155,
      "tool",
      {
        callId: "g1",
        tool: "git",
        stage: "ended",
        result: "ok",
        gitReceipt: { branch: "feat/worker-footer-fix", commits: [], filesChanged: 4, dirty: false },
      },
      BASE_AT + 205_000,
    ),
    rec(sid, 160, "assistant", { text: "四个文件的收尾改动已经全部完成并通过校验。" }, BASE_AT + 220_000),
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "t",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: [
            {
              id: "t1",
              title: "收尾四个文件改动",
              projectId: "p1",
              section: "resolved",
              phase: "done",
              seqNum: 12,
              oarSessionId: sid,
              execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
            },
          ],
          machines: [{ id: "m1", name: "MacBook Air", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            say("m1", "user", "请派发收尾任务。", BASE_AT + 1_000),
            say("m2", "assistant", "已派发任务。", BASE_AT + 2_000),
            made("d1", { id: "t1" }, BASE_AT + 3_000),
          ],
        },
      },
      "GET *api/oar/sessions/oar-t1/records*": {
        status: 200,
        body: { records: tailRecords, nextBeforeSeq: 120, latestGlobalSeq: 160, summary: {} },
      },
      "GET *api/oar/sessions/oar-t1": {
        status: 200,
        body: { id: sid, status: "idle", queuedInputs: [] },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/todos/t1/design*": {
        status: 200,
        body: {
          pages: [
            { fileName: "early-report-1.html", kind: "page", current: { id: "v1", seq: 1, attachmentId: "att-1", createdAt: BASE_AT + 50_000 } },
            { fileName: "early-report-2.html", kind: "page", current: { id: "v2", seq: 2, attachmentId: "att-2", createdAt: BASE_AT + 60_000 } },
            { fileName: "early-report-3.html", kind: "page", current: { id: "v3", seq: 3, attachmentId: "att-3", createdAt: BASE_AT + 70_000 } },
          ],
        },
      },
      "GET *api/oar/sessions/*/events*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        open: true,
      },
    },
  });

  await app.waitFor("started-task-t1", { timeout: 10_000 });
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1", { timeout: 10_000 });
  await app.waitFor("files-changed-card", { timeout: 10_000 });

  const texts = app.texts();
  expect(texts.some((line) => line.includes("修改了 4 个文件"))).toBe(true);
  expect(app.count("task-checkout-branch")).toBe(0);
  expect(texts.some((line) => line.includes("已创建工作目录"))).toBe(false);
  expect(texts.some((line) => line.includes("early-report-1.html"))).toBe(false);
  expect(texts.some((line) => line.includes("early-report-2.html"))).toBe(false);
  expect(texts.some((line) => line.includes("early-report-3.html"))).toBe(false);

  const dir =
    (typeof process !== "undefined" ? process.env?.CAIRN_SHOT_DIR?.trim() : "") ||
    (typeof process !== "undefined" ? process.env?.NSH_SHOT_DIR?.trim() : "") ||
    "dist/nsh-screenshots";
  await app.screenshot(`${dir}/worker-initial-render-settled.png`).catch(() => undefined);
});
