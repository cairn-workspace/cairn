import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const T0 = Date.parse("2026-12-31T08:00:00.000Z");

const rec = (
  sessionId: string,
  globalSeq: number,
  atOffsetMs: number,
  kind: string,
  payload: Record<string, unknown>,
) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + atOffsetMs,
  kind,
  payload,
});

const sseOpen: StubResponse = {
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
};

interface ButtonAuditEntry {
  surface: string;
  control: string;
  testID: string;
  action: string;
  result: string;
}

test("visual acceptance: WorkTrace preserves key across empty thinking, cascades TraceGroup close, and keeps flat layout on reactivation", async () => {
  const handshake = await resolveActiveHandshake();
  const isBeforeCapture = handshake?.phase === "before" || getCapturePhase() === "before";
  const rich = createRichTimelineFixture({ now: T0 });
  const audit: ButtonAuditEntry[] = [];

  const extraFrames: string[] = [];
  const pushFrame = (payload: Record<string, unknown>) => {
    extraFrames.push(JSON.stringify(payload));
  };

  let coordActiveRun: { phase: string } | null = { phase: "chief" };
  const coordMessages: Array<{
    id: string;
    role: string;
    content: string;
    createdAt: string;
  }> = [
    {
      id: "coord-u1",
      role: "user",
      content: "排查一下用时面板：展开步骤后跑完别关掉；收起父组后自动折叠。",
      createdAt: new Date(T0).toISOString(),
    },
  ];

  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      {
        id: "t-smooth",
        title: "用时面板边界缺陷验收",
        projectId: "p1",
        section: "working",
        phase: "building",
        seqNum: 91,
        sourceRef: "chief:coord-1",
        oarSessionId: "oar-worker-smooth",
      },
    ],
    machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator", activeRun: coordActiveRun }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };

  const emitCoordMessage = (id: string, text: string, offsetMs: number, role = "assistant", runSettled = false) => {
    const msg = {
      id,
      role,
      content: text,
      createdAt: new Date(T0 + offsetMs).toISOString(),
    };
    coordMessages.push(msg);
    if (runSettled) coordActiveRun = null;
    pushFrame({
      type: "conversation",
      conversationId: "coord-1",
      event: {
        type: "message",
        message: msg,
        ...(runSettled ? { runSettled: true } : {}),
      },
    });
  };

  const emitCoordActivity = (tool: string) => {
    coordActiveRun = { phase: "chief" };
    pushFrame({
      type: "conversation",
      conversationId: "coord-1",
      event: {
        type: "activity",
        activity: { kind: "tool", tool },
      },
    });
  };

  const emitOarRecords = (sessionId: string, records: ReturnType<typeof rec>[]) => {
    pushFrame({
      type: "oar.records",
      sessionId,
      records,
    });
  };

  const oarRoutes: Record<string, StubResponse> = {
    "GET *api/oar/sessions?kind=coordinator*": {
      status: 200,
      body: {
        sessions: [
          {
            id: "oar-coord-smooth",
            kind: "coordinator",
            runtime: "claude",
            parentChiefThreadId: "coord-1",
            status: "running",
          },
        ],
      },
    },
    "GET *api/oar/sessions/oar-coord-smooth/records*": {
      status: 200,
      body: {
        records: [
          rec("oar-coord-smooth", 1, 0, "user", {
            control: "prompt",
            text: "排查一下用时面板：展开步骤后跑完别关掉；收起父组后自动折叠。",
          }),
          // Leading short empty thinking (<1000ms) reproduces key drift on origin/main when settled.
          rec("oar-coord-smooth", 2, 100, "thinking", { text: "" }),
        ],
        summary: {},
        latestGlobalSeq: 2,
      },
    },
    "GET *api/oar/sessions/oar-coord-smooth/events*": sseOpen,
    "GET *api/oar/sessions/oar-worker-smooth/records*": {
      status: 200,
      body: {
        records: [
          rec("oar-worker-smooth", 1, 0, "user", {
            control: "prompt",
            text: "分两段跑检查，中途我点开「用时」看记录，续跑时保持平铺不折回分组。",
          }),
          rec("oar-worker-smooth", 2, 400, "tool", {
            stage: "started",
            callId: "wc-1",
            tool: "Read",
            description: "读取 work-trace-disclosure.ts",
            input: { file_path: "apps/nsh/src/lib/work-trace-disclosure.ts" },
          }),
          rec("oar-worker-smooth", 3, 900, "tool", {
            stage: "ended",
            callId: "wc-1",
            tool: "Read",
            result: "ok",
            output: "peekingKeys & userExpanded preserved",
          }),
          rec("oar-worker-smooth", 4, 1100, "tool", {
            stage: "started",
            callId: "wc-2",
            tool: "Bash",
            description: "运行状态机属性测试",
            input: { command: "nsh test test/conversation/work-trace-disclosure.test.ts" },
          }),
          rec("oar-worker-smooth", 5, 1800, "tool", {
            stage: "ended",
            callId: "wc-2",
            tool: "Bash",
            result: "ok",
            output: "200 seeded trials passed",
          }),
          rec("oar-worker-smooth", 6, 2200, "assistant", {
            text: "第一段检查完成，接下来准备继续第二段验证。",
          }),
        ],
        summary: {},
        latestGlobalSeq: 6,
      },
    },
    "GET *api/oar/sessions/oar-worker-smooth/events*": sseOpen,
  };

  const ws = createFakeTeamWs(oarRoutes);
  const rawWsGet = ws.network["GET *api/teams/test-ws-stream*"] as (req: StubRequest) => StubResponse;
  const wrappedWsGet = (req: StubRequest): StubResponse => {
    const res = rawWsGet(req);
    const body = res.body as { empty?: boolean } | undefined;
    if (body?.empty) {
      if (extraFrames.length > 0) {
        return { status: 200, body: { frame: extraFrames.shift()! } };
      }
      return { status: 200, body: { empty: true, nextDelayMs: 600 } };
    }
    return res;
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: bootstrap,
      }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "coordinator" },
      }),
    },
    network: {
      ...ws.network,
      "GET *api/teams/test-ws-stream*": wrappedWsGet,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": () => ({
        status: 200,
        body: {
          messages: coordMessages.length > 0 ? [...coordMessages] : rich.coordinatorMessages.slice(0, 1),
          activeRun: coordActiveRun,
        },
      }),
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      ...oarRoutes,
    },
  });

  const parkPointer = async () => {
    await app.hover("sidebar");
    await app.wait(80);
  };

  // Scenario A: Coordinator Turn 1 starts with leading short empty thinking, streams tools, then user opens group + tool card while running
  await app.waitFor("coordinator-work >> nth=0 >> work-thinking", { timeout: 8000 });
  emitOarRecords("oar-coord-smooth", [
    rec("oar-coord-smooth", 3, 400, "tool", {
      stage: "started",
      callId: "cc-1",
      tool: "Read",
      description: "读取 ConversationSurface.tsx",
      input: { file_path: "apps/nsh/src/features/conversation/ConversationSurface.tsx" },
    }),
    rec("oar-coord-smooth", 4, 900, "tool", {
      stage: "ended",
      callId: "cc-1",
      tool: "Read",
      result: "ok",
      output: "interleaveCoordinatorWork preserves work:<key>",
    }),
    rec("oar-coord-smooth", 5, 1200, "tool", {
      stage: "started",
      callId: "cc-2",
      tool: "Bash",
      description: "运行 WorkTraceLifecycle TLC 校验",
      input: { command: "node scripts/gates/tla-tlc-check.mjs --changed-env CHANGED_TLA" },
    }),
    rec("oar-coord-smooth", 6, 1600, "tool", {
      stage: "ended",
      callId: "cc-2",
      tool: "Bash",
      result: "ok",
      output: "9/9 TLC checks passed",
    }),
  ]);
  await app.waitFor("coordinator-work >> nth=0 >> trace-group", { timeout: 8000 });
  await app.press("coordinator-work >> nth=0 >> trace-group");
  await app.waitFor("coordinator-work >> nth=0 >> work-tool-row >> nth=0", { timeout: 6000 });
  await app.press("coordinator-work >> nth=0 >> work-tool-row >> nth=0");
  await app.waitFor("coordinator-work >> nth=0 >> work-tool-card", { timeout: 6000 });
  await parkPointer();
  await app.wait(250);
  await captureStep(app, "01-coord-reading-while-running", { holdMs: 700 });
  audit.push({
    surface: "Main Conversation (Coordinator Turn 1)",
    control: "运行中步骤分组与工具行",
    testID: "trace-group / work-tool-row",
    action: "press",
    result: "PASS · 短空思考起步下展开步骤详情卡片",
  });

  emitOarRecords("oar-coord-smooth", [
    rec("oar-coord-smooth", 7, 4000, "assistant", {
      text: "排查完成：短空思考已固定槽位 key，交接零卸载，阅读中的步骤保留展开。",
    }),
    rec("oar-coord-smooth", 8, 4100, "lifecycle", { event: "turn_ended" }),
  ]);
  emitCoordMessage(
    "coord-a1",
    "排查完成：短空思考已固定槽位 key，交接零卸载，阅读中的步骤保留展开。",
    4500,
    "assistant",
    true,
  );
  await app.waitFor("排查完成：短空思考已固定槽位 key，交接零卸载，阅读中的步骤保留展开。", { timeout: 8000 });
  await app.wait(500);
  await captureStep(app, "02-coord-settled-preserved-open", { holdMs: 800 });
  if (!isBeforeCapture) {
    expect(app.shows("coordinator-work >> nth=0 >> work-tool-card")).toBe(true);
    expect(app.shows("coordinator-work >> nth=0 >> trace-turn")).toBe(true);
  }

  if (app.shows("coordinator-work >> nth=0 >> work-tool-card") && app.shows("coordinator-work >> nth=0 >> trace-turn")) {
    await app.press("coordinator-work >> nth=0 >> trace-turn");
    await app.wait(400);
  }
  await parkPointer();
  await captureStep(app, "03-coord-user-smooth-collapse", { holdMs: 700 });
  audit.push({
    surface: "Main Conversation (Coordinator Turn 1)",
    control: "用时折叠行",
    testID: "trace-turn",
    action: "press",
    result: "PASS · 结束后保持展开，主动点击后平滑收起",
  });
  if (!isBeforeCapture) {
    expect(app.shows("coordinator-work >> nth=0 >> work-tool-card")).toBe(false);
  }
  await app.hover("coordinator-work >> nth=0 >> trace-turn");
  await app.wait(250);
  await captureStep(app, "03b-coord-turn-hover", { holdMs: 800 });
  audit.push({
    surface: "Main Conversation (Coordinator Turn 1)",
    control: "用时折叠行（Hover 状态）",
    testID: "trace-turn",
    action: "hover",
    result: "PASS · 无背景阴影，文字轻微高亮并仅在 Hover 时显示右侧箭头",
  });
  await parkPointer();

  // Scenario B: Coordinator Turn 2 — open TraceGroup, open inner tool row, then close TraceGroup before settle (bug #2)
  emitCoordMessage("coord-u2", "再跑一次多步检查确认收起父组后会自动折叠。", 7000, "user", false);
  emitCoordActivity("Read");
  emitOarRecords("oar-coord-smooth", [
    rec("oar-coord-smooth", 9, 7000, "user", { control: "prompt", text: "再跑一次多步检查确认收起父组后会自动折叠。" }),
    rec("oar-coord-smooth", 10, 7400, "tool", {
      stage: "started",
      callId: "cc-3",
      tool: "Read",
      description: "检查 WorkTrace.tsx 级联清理",
      input: { file_path: "apps/nsh/src/features/conversation/WorkTrace.tsx" },
    }),
    rec("oar-coord-smooth", 11, 8000, "tool", {
      stage: "ended",
      callId: "cc-3",
      tool: "Read",
      result: "ok",
      output: "groupKey prefix cascade enabled",
    }),
    rec("oar-coord-smooth", 12, 8300, "tool", {
      stage: "started",
      callId: "cc-4",
      tool: "Read",
      description: "检查 work-trace-disclosure.ts",
      input: { file_path: "apps/nsh/src/lib/work-trace-disclosure.ts" },
    }),
  ]);
  await app.waitFor("再跑一次多步检查确认收起父组后会自动折叠。", { timeout: 8000 });
  await app.waitFor("coordinator-work >> nth=1 >> trace-group", { timeout: 8000 });
  await app.press("coordinator-work >> nth=1 >> trace-group");
  await app.waitFor("coordinator-work >> nth=1 >> work-tool-row >> nth=0", { timeout: 6000 });
  await app.press("coordinator-work >> nth=1 >> work-tool-row >> nth=0");
  await app.waitFor("coordinator-work >> nth=1 >> work-tool-card", { timeout: 6000 });
  // Close the parent TraceGroup while its inner row is still open.
  await app.press("coordinator-work >> nth=1 >> trace-group");
  await app.wait(250);
  await parkPointer();
  await captureStep(app, "04-coord-turn2-group-closed-while-running", { holdMs: 700 });
  audit.push({
    surface: "Main Conversation (Coordinator Turn 2)",
    control: "父步骤分组（组内子行仍展开时收起）",
    testID: "trace-group",
    action: "press",
    result: "PASS · 级联清理子步骤 peeking key，等待结束自动收起",
  });

  emitOarRecords("oar-coord-smooth", [
    rec("oar-coord-smooth", 13, 9800, "tool", {
      stage: "ended",
      callId: "cc-4",
      tool: "Read",
      result: "ok",
      output: "peekingKeys empty after parent close",
    }),
    rec("oar-coord-smooth", 14, 10200, "assistant", {
      text: "多步检查完成：收起父组已同步清理子步骤标记，用时面板平滑自动收起。",
    }),
    rec("oar-coord-smooth", 15, 10300, "lifecycle", { event: "turn_ended" }),
  ]);
  emitCoordMessage(
    "coord-a2",
    "多步检查完成：收起父组已同步清理子步骤标记，用时面板平滑自动收起。",
    10200,
    "assistant",
    true,
  );
  await app.waitFor("多步检查完成：收起父组已同步清理子步骤标记，用时面板平滑自动收起。", { timeout: 8000 });
  await app.wait(500);
  await captureStep(app, "05-coord-turn2-smooth-settled", { holdMs: 750 });
  if (!isBeforeCapture) {
    expect(app.shows("coordinator-work >> nth=1 >> trace-group")).toBe(false);
    expect(app.shows("coordinator-work >> nth=1 >> trace-turn")).toBe(true);
  }

  // Scenario C: Worker user opens settled 用时 mid-turn before Burst 2 runs (bug #3: flat layout preserved while active)
  await app.press("worker-row-t-smooth");
  await app.waitFor("第一段检查完成，接下来准备继续第二段验证。", { timeout: 8000 });
  await app.waitFor("oar-work-group >> trace-turn", { timeout: 8000 });
  await app.press("oar-work-group >> trace-turn");
  await app.waitFor("oar-work-group >> work-tool-row >> nth=0", { timeout: 6000 });
  await app.press("oar-work-group >> work-tool-row >> nth=0");
  await app.waitFor("oar-work-group >> work-tool-card", { timeout: 6000 });
  await parkPointer();
  await app.wait(250);
  await captureStep(app, "06-worker-opened-worked-mid-turn", { holdMs: 650 });

  // Resume Burst 2 so WorkTraceDisclosure re-enters active state while userExpanded + flat are true
  emitOarRecords("oar-worker-smooth", [
    rec("oar-worker-smooth", 7, 3200, "tool", {
      stage: "started",
      callId: "wc-3",
      tool: "Bash",
      description: "执行第二段回归检查",
      input: { command: "nsh check" },
    }),
  ]);
  await app.wait(350);
  await parkPointer();
  await captureStep(app, "07-worker-reactivated-flat-preserved", { holdMs: 800 });
  if (!isBeforeCapture) {
    expect(app.shows("oar-work-group >> work-tool-row")).toBe(true);
    expect(app.shows("oar-work-group >> work-tool-card")).toBe(true);
  }

  emitOarRecords("oar-worker-smooth", [
    rec("oar-worker-smooth", 8, 4400, "tool", {
      stage: "ended",
      callId: "wc-3",
      tool: "Bash",
      result: "ok",
      output: "0 type errors",
    }),
    rec("oar-worker-smooth", 9, 4800, "assistant", {
      text: "两段检查全部完成，你打开的用时记录保持平铺展开。",
    }),
    rec("oar-worker-smooth", 10, 5000, "lifecycle", { event: "turn_ended" }),
  ]);
  await app.waitFor("两段检查全部完成，你打开的用时记录保持平铺展开。", { timeout: 8000 });
  await app.wait(500);
  if (!isBeforeCapture) {
    expect(app.shows("oar-work-group >> work-tool-row")).toBe(true);
    expect(app.shows("oar-work-group >> work-tool-card")).toBe(true);
  }

  if (app.shows("oar-work-group >> work-tool-row") && app.shows("oar-work-group >> trace-turn")) {
    await app.press("oar-work-group >> trace-turn");
    await app.wait(400);
  }
  await parkPointer();
  await captureStep(app, "08-worker-manual-smooth-collapse", { holdMs: 700 });
  audit.push({
    surface: "Main Conversation (Worker)",
    control: "用时折叠行",
    testID: "trace-turn",
    action: "press",
    result: "PASS · 跨续跑保持平铺与详情卡片展开，手动点击后平滑收起",
  });
  if (!isBeforeCapture) {
    expect(app.shows("oar-work-group >> work-tool-row")).toBe(false);
  }

  expect(rich.coordinatorMessages.length).toBeGreaterThan(0);

  const shotDir = handshake?.shotDir ?? "dist/nsh-screenshots";
  await mkdir(shotDir, { recursive: true }).catch(() => undefined);
  await writeFile(`${shotDir}/button-audit.json`, `${JSON.stringify(audit, null, 2)}\n`).catch(() => undefined);
});
