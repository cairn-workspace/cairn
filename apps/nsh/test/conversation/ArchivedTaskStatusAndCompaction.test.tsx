import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";

const COMPACTION_ID = "compaction-ct-cairn-sess1:epoch-2:1700000003000";

async function openReproApp() {
  let compactionCalls = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          teams: [{ id: "team-demo", name: "Demo", automaticAccountSwitching: true }],
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "rose", group: "项目", baseBranch: "main" }],
          todos: [
            {
              id: "t-run-1",
              title: "精简任务卡片信息布局，重要信息放同一行",
              projectId: "p1",
              section: "working",
              phase: "building",
              seqNum: 101,
              hasChanges: true,
              oarSessionId: "oar-run-1",
              archivedAt: null,
              execution: { runtime: "antigravity" },
            },
            {
              id: "t-run-2",
              title: "提交反馈问题",
              projectId: "p1",
              section: "working",
              phase: "building",
              seqNum: 102,
              hasChanges: true,
              oarSessionId: "oar-run-2",
              archivedAt: null,
              execution: { runtime: "antigravity" },
            },
          ],
          archivedTodos: [
            {
              id: "t-arch",
              title: "发送后输入框消息仍留在输入框里",
              projectId: "p1",
              section: "archived",
              phase: "needs_input",
              seqNum: 99,
              oarSessionId: "oar-arch",
              archivedAt: "2026-12-31T06:30:00.000Z",
              execution: { runtime: "antigravity" },
            },
          ],
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
          chiefThreads: [
            { id: "ct-main", projectId: null, title: "Coordinator" },
            { id: "ct-cairn", projectId: "p1", title: "cairn" },
          ],
          coordinatorChief: { threadId: "ct-main" },
        },
      },
      "GET *api/conversations/ct-main/messages*": {
        status: 200,
        body: { messages: [] },
      },
      "GET *api/conversations/ct-cairn/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m-user-1",
              role: "user",
              content: "核对任务进度与重复任务处理。",
              createdAt: 1700000001000,
            },
            {
              id: "rep-1",
              role: "system",
              content: {
                kind: "thread-report",
                todoId: "t-run-1",
                phase: "working",
                seqNum: 101,
                title: "精简任务卡片信息布局，重要信息放同一行",
                line: "改动已通过检查。",
              },
              createdAt: 1700000002000,
            },
            {
              id: "rep-2",
              role: "system",
              content: {
                kind: "thread-report",
                todoId: "t-arch",
                phase: "needs-you",
                seqNum: 99,
                title: "发送后输入框消息仍留在输入框里",
                line: "等待你确认合并策略。",
              },
              createdAt: 1700000002100,
            },
            {
              id: "rep-3",
              role: "system",
              content: {
                kind: "thread-report",
                todoId: "t-run-2",
                phase: "working",
                seqNum: 102,
                title: "提交反馈问题",
                line: "正在返工。",
              },
              createdAt: 1700000002200,
            },
            {
              id: "q-merge",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "req-merge-1",
                status: "answered",
                questions: [
                  {
                    header: "合并到主干并验收上线",
                    question: "是否合并任务卡片精简布局的改动？",
                    options: [{ label: "合并" }],
                  },
                ],
                answers: [{ header: "合并到主干并验收上线", text: "合并" }],
              }),
              createdAt: 1700000002300,
            },
            {
              id: "m-asst-1",
              role: "assistant",
              content:
                "重复任务确认了：[发送后输入框消息仍留在输入框里](todo:t-arch) 的改动和 [提交反馈问题](todo:t-run-2) 改了同一批文件，已将前者归档，只留后者继续处理。",
              createdAt: 1700000002500,
            },
            {
              id: COMPACTION_ID,
              role: "system",
              content: JSON.stringify({ kind: "compaction" }),
              createdAt: 1700000003000,
            },
          ],
        },
      },
      [`GET *api/teams/team-demo/chief/threads/ct-cairn/compactions/compaction-ct-cairn-sess1*`]: () => {
        compactionCalls += 1;
        if (compactionCalls === 1) {
          return { status: 500, body: { error: "Internal server error" } };
        }
        return {
          status: 200,
          body: {
            markerId: COMPACTION_ID,
            empty: false,
            summary: {
              lead: "已确认重复任务归档并继续推进反馈修复。",
              decisions: ["归档重复任务「发送后输入框消息仍留在输入框里」"],
              tasks: [
                { todoId: "t-arch", title: "发送后输入框消息仍留在输入框里", phase: "needs_input", note: "已归档" },
                { todoId: "t-run-2", title: "提交反馈问题", phase: "building", note: "返工中" },
              ],
              pending: ["等待反馈问题返工完成"],
              narrative: [],
              clues: [],
              source: "model",
              generatedAt: 1700000003000,
              messageCount: 12,
            },
          },
        };
      },
      "GET *api/oar/sessions/oar-arch/records*": {
        status: 200,
        body: {
          records: [
            {
              sessionId: "oar-arch",
              runEpoch: 1,
              oarSeq: 1,
              globalSeq: 1,
              at: 1700000000500,
              kind: "assistant",
              payload: { text: "归档任务历史记录已成功加载。" },
            },
          ],
          summary: {},
          latestGlobalSeq: 1,
        },
      },
      "GET *api/oar/sessions/oar-arch/stream*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        open: true,
      },
      "GET *api/oar/sessions/oar-arch/events*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        open: true,
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/todos/t-arch*": {
        status: 200,
        body: {
          id: "t-arch",
          title: "发送后输入框消息仍留在输入框里",
          projectId: "p1",
          section: "archived",
          phase: "needs_input",
          spec: "Archived task detail spec.",
          oarSessionId: "oar-arch",
          archivedAt: "2026-12-31T06:30:00.000Z",
          v: 1,
        },
      },
    },
  });

  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.waitFor("reported-task-t-arch");
  await app.waitFor(`id:compaction-divider-${COMPACTION_ID}`);
  return { app, getCompactionCalls: () => compactionCalls };
}

test("archived task status stays consistent across reported group, inline mention, hover card, right panel, and opens transcript; compaction summary offers retry", async () => {
  const { app, getCompactionCalls } = await openReproApp();

  if (!app.shows("tasks-section-completed") && app.shows("right-toggle-btn")) {
    await app.press("right-toggle-btn");
  }
  await app.waitFor("tasks-section-completed");
  await app.press("tasks-section-completed");
  await app.waitFor("task-row-t-arch");

  const helpCount = app.count("task-help");
  const archivedCount = app.count("task-check-circle");
  await app.screenshot("dist/nsh-screenshots/01-archived-status-consistent.png").catch(() => undefined);

  const layoutOpts = {
    siblingTestIds: ["reported-task-t-arch"],
    actionButtonTestIds: [`id:compaction-toggle-${COMPACTION_ID}`],
  };
  const restingSnap = captureLayoutSnapshot(app, layoutOpts);

  await app.hover(`id:compaction-toggle-${COMPACTION_ID}`);
  await app.wait(150);
  await app.screenshot("dist/nsh-screenshots/01b-compaction-hover.png").catch(() => undefined);
  const hoverSnap = captureLayoutSnapshot(app, layoutOpts);

  await app.hover("reported-task-t-arch");
  await app.waitFor("hover-todo");
  await app.wait(120);
  const hoverTexts = app.texts().join(" ");

  await app.press(`id:compaction-toggle-${COMPACTION_ID}`);
  await app.waitFor(`id:summary-error-${COMPACTION_ID}`);
  await app.wait(220);
  await app.screenshot("dist/nsh-screenshots/02-compaction-retry.png").catch(() => undefined);
  const errorSnap = captureLayoutSnapshot(app, layoutOpts);

  expect(app.shows("reported-task-t-arch")).toBe(true);
  expect(app.shows("open-mention-t-arch")).toBe(true);
  expect(app.shows("task-row-t-arch")).toBe(true);
  expect(helpCount).toBe(0);
  expect(archivedCount).toBe(3);
  expect(hoverTexts).toContain("已完成");
  expect(hoverTexts).not.toContain("需要你处理");
  assertZeroLayoutShift(restingSnap, hoverSnap, 1);
  assertZeroLayoutShift(restingSnap, errorSnap, 1);

  await app.waitFor(`id:summary-error-${COMPACTION_ID}-retry`);
  expect(getCompactionCalls()).toBe(1);

  await app.press(`id:summary-error-${COMPACTION_ID}-retry`);
  await app.waitFor(`id:summary-markdown-${COMPACTION_ID}`);
  await app.waitUntil(() => app.texts().join(" ").includes("已压缩 12 条消息"));
  expect(getCompactionCalls()).toBe(2);
  assertZeroLayoutShift(restingSnap, captureLayoutSnapshot(app, layoutOpts), 1);
  await app.screenshot("dist/nsh-screenshots/03-compaction-loaded.png").catch(() => undefined);

  await app.press("open-mention-t-arch");
  await app.waitUntil(() => app.texts().join(" ").includes("归档任务历史记录已成功加载。"));
  await app.screenshot("dist/nsh-screenshots/04-archived-task-opened.png").catch(() => undefined);
});
