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

test("visual acceptance: WorkTrace stays open while reading on settle and animates smooth collapse across Coordinator and Worker", async () => {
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
      content: "排查一下用时面板：我展开看步骤的时候，跑完别直接关掉；没展开的话平滑收起。",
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
        title: "用时面板平滑收起验收",
        projectId: "p1",
        section: "working",
        phase: "building",
        seqNum: 88,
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
            text: "排查一下用时面板：我展开看步骤的时候，跑完别直接关掉；没展开的话平滑收起。",
          }),
          rec("oar-coord-smooth", 2, 400, "tool", {
            stage: "started",
            callId: "cc-1",
            tool: "Read",
            description: "读取 ConversationSurface.tsx",
            input: { file_path: "apps/nsh/src/features/conversation/ConversationSurface.tsx" },
          }),
          rec("oar-coord-smooth", 3, 900, "tool", {
            stage: "ended",
            callId: "cc-1",
            tool: "Read",
            result: "ok",
            output: "interleaveCoordinatorWork preserves work:<key>",
          }),
          rec("oar-coord-smooth", 4, 1200, "tool", {
            stage: "started",
            callId: "cc-2",
            tool: "Bash",
            description: "运行 WorkTraceLifecycle TLC 校验",
            input: { command: "node scripts/gates/tla-tlc-check.mjs --changed-env CHANGED_TLA" },
          }),
          rec("oar-coord-smooth", 5, 1600, "tool", {
            stage: "ended",
            callId: "cc-2",
            tool: "Bash",
            result: "ok",
            output: "Running final assertion...",
          }),
        ],
        summary: {},
        latestGlobalSeq: 5,
      },
    },
    "GET *api/oar/sessions/oar-coord-smooth/events*": sseOpen,
    // Scenario C starts after Burst 1's interim assistant message (no turn_ended),
    // so the Worker trace temporarily shows "用时 2 秒" before Burst 2 resumes.
    "GET *api/oar/sessions/oar-worker-smooth/records*": {
      status: 200,
      body: {
        records: [
          rec("oar-worker-smooth", 1, 0, "user", {
            control: "prompt",
            text: "分两段跑检查，中途我点开「用时」看记录，跑完后不要收起。",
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

  // Scenario A: Coordinator user opens group + tool step card while running
  await app.waitFor("coordinator-work", { timeout: 8000 });
  await app.waitFor("trace-group", { timeout: 8000 });
  await app.press("trace-group");
  await app.waitFor("work-tool-row >> nth=0", { timeout: 6000 });
  await app.press("work-tool-row >> nth=0");
  await app.waitFor("work-tool-card", { timeout: 6000 });
  await parkPointer();
  await app.wait(250);
  await captureStep(app, "01-coord-reading-while-running", { holdMs: 700 });
  audit.push({
    surface: "Main Conversation (Coordinator)",
    control: "运行中步骤分组与工具行",
    testID: "trace-group / work-tool-row",
    action: "press",
    result: "PASS · 展开工具步骤详情卡片，准备等待本轮结束",
  });

  // Deliver Coordinator reply (triggers trailing -> before relocation)
  emitOarRecords("oar-coord-smooth", [
    rec("oar-coord-smooth", 6, 4000, "assistant", {
      text: "排查完成：交接处已改为同一列表渲染，阅读中的步骤会保留展开。",
    }),
    rec("oar-coord-smooth", 7, 4100, "lifecycle", { event: "turn_ended" }),
  ]);
  emitCoordMessage(
    "coord-a1",
    "排查完成：交接处已改为同一列表渲染，阅读中的步骤会保留展开。",
    4500,
    "assistant",
    true,
  );
  await app.waitFor("排查完成：交接处已改为同一列表渲染，阅读中的步骤会保留展开。", { timeout: 8000 });
  await app.wait(500);
  await captureStep(app, "02-coord-settled-preserved-open", { holdMs: 800 });
  if (!isBeforeCapture) {
    expect(app.shows("work-tool-card")).toBe(true);
    expect(app.shows("trace-turn")).toBe(true);
  }

  // Manually collapse Coordinator trace (only when it stayed open; on `before` it already snapped shut)
  if (app.shows("work-tool-card") && app.shows("trace-turn")) {
    await app.press("trace-turn");
    await app.wait(400);
  }
  await parkPointer();
  await captureStep(app, "03-coord-user-smooth-collapse", { holdMs: 700 });
  audit.push({
    surface: "Main Conversation (Coordinator)",
    control: "用时折叠行",
    testID: "trace-turn",
    action: "press",
    result: "PASS · 用户主动点击后平滑收起步骤详情卡片",
  });
  if (!isBeforeCapture) {
    expect(app.shows("work-tool-card")).toBe(false);
  }

  // Scenario B: Coordinator Turn 2 (untouched) runs then smoothly auto-collapses
  emitCoordMessage("coord-u2", "再跑一次单段检查确认自动收起过渡。", 7000, "user", false);
  emitCoordActivity("Bash");
  emitOarRecords("oar-coord-smooth", [
    rec("oar-coord-smooth", 8, 7000, "user", { control: "prompt", text: "再跑一次单段检查确认自动收起过渡。" }),
    rec("oar-coord-smooth", 9, 7400, "tool", {
      stage: "started",
      callId: "cc-3",
      tool: "Read",
      description: "检查 WorkTrace.tsx 动画参数",
      input: { file_path: "apps/nsh/src/features/conversation/WorkTrace.tsx" },
    }),
    rec("oar-coord-smooth", 10, 8000, "tool", {
      stage: "ended",
      callId: "cc-3",
      tool: "Read",
      result: "ok",
      output: "animateLayout('fold') enabled",
    }),
    rec("oar-coord-smooth", 11, 8300, "tool", {
      stage: "started",
      callId: "cc-4",
      tool: "Bash",
      description: "确认单段收起过渡帧",
      input: { command: "nsh test test/conversation/work-trace-disclosure.test.ts" },
    }),
  ]);
  await app.waitFor("再跑一次单段检查确认自动收起过渡。", { timeout: 8000 });
  await app.wait(450);
  await captureStep(app, "04-coord-turn2-running", { holdMs: 700 });

  emitOarRecords("oar-coord-smooth", [
    rec("oar-coord-smooth", 12, 9800, "tool", {
      stage: "ended",
      callId: "cc-4",
      tool: "Bash",
      result: "ok",
      output: "pass 6/6",
    }),
    rec("oar-coord-smooth", 13, 10200, "assistant", {
      text: "单段检查完成：未展开的用时面板已通过高度与透明度动画平滑收起。",
    }),
    rec("oar-coord-smooth", 14, 10300, "lifecycle", { event: "turn_ended" }),
  ]);
  emitCoordMessage(
    "coord-a2",
    "单段检查完成：未展开的用时面板已通过高度与透明度动画平滑收起。",
    10200,
    "assistant",
    true,
  );
  await app.waitFor("单段检查完成：未展开的用时面板已通过高度与透明度动画平滑收起。", { timeout: 8000 });
  await app.wait(450);
  await captureStep(app, "05-coord-turn2-smooth-settled", { holdMs: 750 });

  // Scenario C: Worker user opens settled 用时 mid-turn before Burst 2 runs and finishes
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

  // Resume Burst 2 so WorkTraceDisclosure re-enters active state
  emitOarRecords("oar-worker-smooth", [
    rec("oar-worker-smooth", 7, 3200, "tool", {
      stage: "started",
      callId: "wc-3",
      tool: "Bash",
      description: "执行第二段回归检查",
      input: { command: "nsh check" },
    }),
  ]);
  await app.wait(300);

  // Finish Burst 2 and settle
  emitOarRecords("oar-worker-smooth", [
    rec("oar-worker-smooth", 8, 4400, "tool", {
      stage: "ended",
      callId: "wc-3",
      tool: "Bash",
      result: "ok",
      output: "0 type errors",
    }),
    rec("oar-worker-smooth", 9, 4800, "assistant", {
      text: "两段检查全部完成，你打开的用时记录保持展开。",
    }),
    rec("oar-worker-smooth", 10, 5000, "lifecycle", { event: "turn_ended" }),
  ]);
  await app.waitFor("两段检查全部完成，你打开的用时记录保持展开。", { timeout: 8000 });
  await app.wait(500);
  await captureStep(app, "07-worker-settled-still-open", { holdMs: 800 });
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
    result: "PASS · 跨续跑保留展开状态，手动点击后平滑收起",
  });
  if (!isBeforeCapture) {
    expect(app.shows("oar-work-group >> work-tool-row")).toBe(false);
  }

  expect(rich.coordinatorMessages.length).toBeGreaterThan(0);

  const shotDir = handshake?.shotDir ?? "dist/nsh-screenshots";
  await mkdir(shotDir, { recursive: true }).catch(() => undefined);
  await writeFile(`${shotDir}/button-audit.json`, `${JSON.stringify(audit, null, 2)}\n`).catch(() => undefined);
});
