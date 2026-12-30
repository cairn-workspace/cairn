import { writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], undefined | string>;

const NOW = 1_766_480_000_000;

const COORD_MESSAGES = [
  { id: "m1", role: "user", content: "帮我同时推进登录跳转修复和发布说明整理。", createdAt: NOW },
  {
    id: "m2",
    role: "assistant",
    content: "主对话保持在线，两个任务已经并行派发。",
    createdAt: NOW + 1_000,
    startedTasks: [
      { id: "t1", title: "修复登录跳转", status: "in_progress", sessionId: "oar-t1" },
      { id: "t2", title: "整理发布说明", status: "waiting_input", sessionId: "oar-t2" },
    ],
  },
];

const rec = (sessionId: string, seq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  seq,
  kind,
  ts: NOW + seq * 1_000,
  payload,
});

const page = (...records: ReturnType<typeof rec>[]) => ({
  status: 200,
  body: { records, hasMore: false, nextCursor: null },
});

const sse = () => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: "",
});

test("Worker TaskThreadTab isolates scoped attachments, allows attachment-only send, and opens / suggestions", async () => {
  await writeFile(`${homedir()}/coord-only.txt`, "coord");
  await writeFile(`${homedir()}/login-notes.md`, "png");

  const sentToT1: string[] = [];
  let uploadSeq = 0;

  const network: Network = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [{ id: "p1", name: "cairn", path: "/tmp/cairn" }],
        todos: [
          {
            id: "t1",
            projectId: "p1",
            title: "修复登录跳转",
            status: "in_progress",
            oarSessionId: "oar-t1",
            execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
            updatedAt: NOW + 2_000,
          },
          {
            id: "t2",
            projectId: "p1",
            title: "整理发布说明",
            status: "waiting_input",
            oarSessionId: "oar-t2",
            execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m1" },
            updatedAt: NOW + 3_000,
          },
        ],
        machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *api/conversations/*": { status: 200, body: { messages: COORD_MESSAGES } },
    "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/oar-t1/records*": page(
      rec("oar-t1", 1, "user", { text: "修复 OAuth 登录完成后未跳回原页面。" }),
      rec("oar-t1", 2, "assistant", { text: "正在检查登录跳转中间件。" }),
    ),
    "GET *api/oar/sessions/oar-t2/records*": page(
      rec("oar-t2", 1, "user", { text: "汇总本周已合并 PR 并起草发布说明。" }),
      rec("oar-t2", 2, "assistant", { text: "等待补充发布说明。" }),
    ),
    "POST *api/uploads/grant": () => {
      uploadSeq += 1;
      return {
        status: 200,
        body: { uploadUrl: "/up", grant: "g", key: `team-demo/f${uploadSeq}.bin`, attachmentId: `att-${uploadSeq}` },
      };
    },
    "POST *up/upload": { status: 200, body: {} },
    "POST *api/oar/sessions/oar-t1/input": (req) => {
      const parsed = JSON.parse(req.body ?? "{}") as { text?: string };
      sentToT1.push(parsed.text ?? "");
      return { status: 200, body: { ok: true } };
    },
    "GET *api/events*": sse(),
    "GET *api/oar/sessions/*/events*": sse(),
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network,
  });

  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("task-thread-composer-input");

  await app.dropFiles("conversation-pane", [`file://${homedir()}/coord-only.txt`]);
  await app.waitFor("coord-only.txt");
  expect(app.shows("task-pending-attachments-t1")).toBe(false);

  await app.dropFiles("task-thread-tab-t1", [`file://${homedir()}/login-notes.md`]);
  await app.waitFor("task-pending-attachments-t1");
  await app.waitFor("login-notes.md");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/8022-01-worker-composer-attachments.png").catch(() => undefined);

  await app.press("worker-row-t2");
  await app.waitFor("task-thread-tab-t2");
  expect(app.shows("task-pending-attachments-t2")).toBe(false);
  expect(app.texts().includes("login-notes.md")).toBe(false);

  await app.press("worker-row-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("login-notes.md");
  await app.press("task-thread-send-btn");
  await app.waitUntil(() => sentToT1.length === 1);
  expect(sentToT1[0]).toContain("login-notes.md");
  expect(app.shows("task-pending-attachments-t1")).toBe(false);
  expect(app.texts().includes("coord-only.txt")).toBe(true);

  await app.type("task-thread-composer-input", "/");
  await app.waitFor("composer-suggestions");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/8022-02-worker-composer-suggestions.png").catch(() => undefined);
});
