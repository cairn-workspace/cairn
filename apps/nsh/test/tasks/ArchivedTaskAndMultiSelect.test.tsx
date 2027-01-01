import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1_790_000_000_000 + globalSeq * 1000,
  kind,
  payload,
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

const initialTodos = () => [
  {
    id: "t-run",
    title: "修复登录跳转",
    projectId: "p1",
    section: "working",
    phase: "building",
    seqNum: 12,
    oarSessionId: "oar-run",
    archivedAt: null as string | null,
    execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
  },
  {
    id: "t-wait",
    title: "整理发布说明",
    projectId: "p1",
    section: "needs_input",
    phase: "waiting",
    seqNum: 13,
    oarSessionId: "oar-wait",
    archivedAt: null as string | null,
    execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m1" },
  },
  {
    id: "t-arch",
    title: "历史回归排查",
    projectId: "p1",
    section: "resolved",
    phase: "done",
    seqNum: 9,
    oarSessionId: "oar-arch",
    archivedAt: "2026-12-20T00:00:00.000Z" as string | null,
    execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
  },
];

async function waitUntil(pred: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condition not met within " + ms + "ms");
}

async function snap(app: Awaited<ReturnType<typeof open>>, name: string) {
  const ok = await app.screenshot(`dist/nsh-screenshots/${name}.png`).then(
    () => true,
    () => false,
  );
  if (ok) await new Promise((r) => setTimeout(r, 1200));
}

test("archived task opens read-only with restore overlay and multi-select shows state-aware bottom bar", async () => {
  const todos = initialTodos();
  const hits: string[] = [];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos,
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      }),
      "GET *api/conversations/*": {
        status: 200,
        body: { messages: [say("m1", "assistant", "右侧任务面板可查看归档任务与批量操作。", 1_790_000_001_000)] },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-arch/records*": page(
        rec("oar-arch", 1, "user", { text: "排查上周回归问题。" }),
        rec("oar-arch", 2, "assistant", { text: "已定位原因并修复，该任务现已归档。" }),
      ),
      "GET *api/oar/sessions/oar-run/records*": page(rec("oar-run", 1, "user", { text: "修复登录跳转。" })),
      "GET *api/oar/sessions/oar-wait/records*": page(rec("oar-wait", 1, "user", { text: "整理发布说明。" })),
      "GET *api/oar/sessions/*/events*": sse(),
      "POST *api/todos/t-arch/unarchive": (_req: StubRequest) => {
        hits.push("unarchive:t-arch");
        const target = todos.find((t) => t.id === "t-arch");
        if (target) target.archivedAt = null;
        return { status: 200, body: { ok: true } };
      },
      "POST *api/todos/t-run/stop-and-done": () => {
        hits.push("stop:t-run");
        return { status: 200, body: { ok: true } };
      },
      "POST *api/todos/t-wait/orchestrate": () => {
        hits.push("start:t-wait");
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("right-toggle-btn");
  await app.press("right-toggle-btn");
  await app.waitFor("tasks-section-completed");
  await app.press("tasks-section-completed");
  await app.waitFor("task-row-t-arch");
  await app.press("task-row-t-arch");

  await app.waitFor("task-archived-overlay");
  await app.waitFor("task-archived-restore-btn");
  await app.wait(500);
  await snap(app, "01-archived-readonly-overlay");

  await app.press("task-archived-restore-btn");
  await waitUntil(() => hits.includes("unarchive:t-arch"));
  await waitUntil(() => !app.shows("task-archived-overlay"));
  await app.wait(500);
  await snap(app, "02-archived-restored");

  await app.keyboard.press("alt+shift+mod+t");
  await app.waitFor("task-row-t-run");
  await assertStableAcrossTransition(
    app,
    { siblingTestIds: ["task-row-t-run", "task-row-t-wait"] },
    async () => {
      await app.press("task-select-t-run");
      await app.waitFor("task-selection-bar");
    },
  );
  expect(app.shows("task-batch-stop-btn")).toBe(true);
  expect(app.shows("task-batch-archive-btn")).toBe(true);
  expect(app.shows("task-batch-delete-btn")).toBe(true);
  expect(app.shows("task-batch-start-btn")).toBe(false);
  expect(app.shows("task-batch-restore-btn")).toBe(false);
  await app.wait(500);
  await snap(app, "03-multiselect-running");

  await app.press("task-select-t-wait");
  await app.waitFor("task-batch-start-btn");
  expect(app.shows("task-batch-stop-btn")).toBe(true);
  await app.wait(500);
  await snap(app, "04-multiselect-mixed");

  await app.press("task-batch-start-btn");
  await waitUntil(() => hits.includes("start:t-wait"));
  await waitUntil(() => !app.shows("task-selection-bar"));
  await app.wait(500);
  await snap(app, "05-multiselect-after-action");
});
