import process from "process";
import { expect, test, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const NOW = Date.now() - 180_000;
const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>, at = NOW + globalSeq * 1_000) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at,
  kind,
  payload,
});
const step = (session: string, seq: number, callId: string, stage: string, tool: string, input: unknown, output?: string, at?: number) =>
  rec(session, seq, "tool", { callId, stage, tool, input, ...(stage === "ended" ? { result: "ok", output: output ?? "" } : {}) }, at);

test("Jan 1 main page fixes: consistent help icon, muted hover duration, visible right-side pane dividers", async () => {
  setLocale("zh-CN");
  const messages = [
    ...createRichTimelineFixture({ now: NOW - 200_000 }).coordinatorMessages,
    { id: "u1", role: "user", content: "看看两个只读测试任务的结果", createdAt: NOW },
    {
      id: "a1",
      role: "assistant",
      content: "两个模型各派了一个只读测试任务，都已开始：DeepSeek V4.1 Flash 可用性测试 和 GLM-5.3-Flash 可用性测试。",
      createdAt: NOW + 9_000,
    },
    { id: "d1", role: "assistant", content: { kind: "toolcall", call: { id: "call-1", name: "dispatch_task", arguments: { title: "只读测试" }, result: {}, startedAt: NOW + 1_000, endedAt: NOW + 17_000 } }, createdAt: NOW + 17_000 },
    { id: "a2", role: "assistant", content: "你去测别的内容告诉我，我再换题重派。", createdAt: NOW + 18_000 },
    {
      id: "q1",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-jan1",
        status: "pending",
        questions: [
          {
            header: "处理方式",
            question: "要不要为这三项问题开 issue 根治？",
            options: [
              { label: "开 issue 根治（推荐）", description: "分别为三项问题建立任务单。" },
              { label: "先只记录", description: "暂不派单。" },
            ],
            multiSelect: false,
          },
        ],
      }),
      createdAt: NOW + 28_000,
    },
  ];
  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      { id: "t-help", title: "任务用时不准与状态样式统一", projectId: "p1", section: "needs_input", phase: "waiting", seqNum: 71, lastRunAt: 5 },
      { id: "t-run", title: "排查派单账号选择权重", projectId: "p1", section: "running", phase: "building", seqNum: 72, lastRunAt: 3, oarSessionId: "oar-x" },
    ],
    machines: [],
    chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };
  const ws = createFakeTeamWs({
    "GET *api/conversations/coord-1/messages*": { status: 200, body: { messages } },
    "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [{ id: "co-1", kind: "coordinator", runtime: "claude", status: "active", parentChiefThreadId: "coord-1" }] } },
    "GET *api/oar/sessions/co-1/records*": {
      status: 200,
      body: {
        records: [
          step("co-1", 1, "c1", "started", "mcp__cairn__inspect_task", { taskIds: ["t-help"] }),
          step("co-1", 2, "c1", "ended", "mcp__cairn__inspect_task", { taskIds: ["t-help"] }, "done"),
          rec("co-1", 9, "lifecycle", { event: "turn_ended" }, NOW + 27_000),
        ],
        summary: {},
        latestGlobalSeq: 9,
      },
    },
  });
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [{ id: "co-1", kind: "coordinator", runtime: "claude", status: "active", parentChiefThreadId: "coord-1" }] } },
      "GET *api/oar/sessions/co-1/records*": {
        status: 200,
        body: {
          records: [
            step("co-1", 1, "c1", "started", "bash", { command: "git status" }, undefined, NOW + 1_000),
            step("co-1", 2, "c1", "ended", "bash", { command: "git status" }, "ok", NOW + 6_000),
            step("co-1", 3, "c2", "started", "mcp__cairn__dispatch_task", { title: "只读测试" }, undefined, NOW + 7_000),
            step("co-1", 4, "c2", "ended", "mcp__cairn__dispatch_task", { title: "只读测试" }, "ok", NOW + 17_000),
            rec("co-1", 5, "lifecycle", { event: "turn_ended" }, NOW + 18_000),
          ],
          summary: {},
          latestGlobalSeq: 9,
        },
      },
      "GET *api/oar/sessions/co-1/events*": sse(),
      "GET *api/oar/sessions/oar-x/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
      "GET *api/oar/sessions/oar-x/events*": sse(),
      "GET *api/teams/*/artifact-notes": { status: 200, body: [] },
      "GET *api/teams/*/memories": { status: 200, body: { files: [] } },
    },
  });
  await app.waitFor("question-panel", { timeout: 10000 });
  await app.waitFor("worker-row-t-help", { timeout: 10000 });
  await app.wait(settle(350));
  await app.screenshot("dist/nsh-screenshots/jan1-01-main-help-and-duration.png").catch(() => undefined);

  // Hover the duration trigger: after the fix the label keeps the same muted ink as the resting label.
  expect(app.count("trace-turn")).toBeGreaterThanOrEqual(2);
  await app.hover("trace-turn >> nth=0");
  await app.wait(settle(250));
  await app.screenshot("dist/nsh-screenshots/jan1-02-duration-hover.png").catch(() => undefined);

  // Open the right panel in split view to inspect the pane divider lines on the right side.
  await app.press("right-toggle-btn");
  await app.waitFor("right-panel", { timeout: 5000 });
  await app.wait(settle(450));
  await app.screenshot("dist/nsh-screenshots/jan1-03-split-dividers.png").catch(() => undefined);
});

function settle(ms: number): number {
  return process.env.CAIRN_FAST_TEST === "1" ? Math.min(ms, 60) : ms;
}
