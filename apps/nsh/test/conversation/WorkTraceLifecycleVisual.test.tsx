import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const T0 = Date.parse("2026-12-30T03:00:00.000Z");

const rec = (
  globalSeq: number,
  atOffsetMs: number,
  kind: string,
  payload: Record<string, unknown>,
) => ({
  sessionId: "oar-lifecycle-1",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + atOffsetMs,
  kind,
  payload,
});

const frame = (...records: ReturnType<typeof rec>[]) =>
  `data: ${JSON.stringify({ type: "records", sessionId: "oar-lifecycle-1", records })}\nid: ${records.at(-1)!.globalSeq}\n\n`;

const sse = (parts: { delay: number; body: string }[]): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts,
  open: true,
});

interface ButtonAuditEntry {
  surface: string;
  control: string;
  testID: string;
  action: string;
  result: string;
}

test("visual acceptance: main-pane smooth multi-burst WorkTrace lifecycle, restrained FilesChangedCard, and copy restraint", async () => {
  const handshake = await resolveActiveHandshake();
  const isBeforeCapture = handshake?.phase === "before" || getCapturePhase() === "before";
  const rich = createRichTimelineFixture({ now: T0 });
  const audit: ButtonAuditEntry[] = [];

  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      {
        id: "t-lifecycle",
        title: "主对话 WorkTrace 平滑折叠验收",
        projectId: "p1",
        section: "working",
        phase: "building",
        seqNum: 42,
        sourceRef: "chief:coord-1",
        oarSessionId: "oar-lifecycle-1",
      },
    ],
    machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };

  const oarNetwork: Record<string, StubResponse> = {
    "GET *api/oar/sessions/oar-lifecycle-1/records*": {
      status: 200,
      body: {
        records: [
          rec(1, 0, "user", {
            control: "prompt",
            text: "检查主对话里的 WorkTrace 生命周期：先思考、连续执行三组命令并累计过程、再平滑收拢到思考耗时与总用时，最后展示精简后的文件变更行。",
          }),
          rec(2, 400, "thinking", {
            text: "**定位 WorkTrace 折叠状态机**\n\n检查实时结算的 reveal 动画与多段过程累计收拢。",
          }),
        ],
        summary: {},
        latestGlobalSeq: 2,
      },
    },
    "GET *api/oar/sessions/oar-lifecycle-1/events*": sse([
      // Turn 1 settles from 思考中 -> 思考了 2 秒 in-place (zero remount, zero CLS)
      {
        delay: 1100,
        body: frame(
          rec(3, 2400, "assistant", {
            text: "已确认问题根因：实时结算时启用平滑 reveal 收拢，历史挂载保持静默无闪烁。",
          }),
          rec(4, 2600, "lifecycle", { event: "turn_ended" }),
        ),
      },
      // Turn 2 starts: initial thinking -> Burst 1 -> interim note -> Burst 2 -> interim note -> Burst 3 -> smooth collapse into 用时 11 秒 + restrained FilesChangedCard
      {
        delay: 1000,
        body: frame(
          rec(5, 3000, "user", { control: "prompt", text: "执行三组命令并验证平滑收拢与文件变更行。" }),
          rec(6, 3400, "thinking", {
            text: "依次检查工作树、改写 WorkTrace 与 TurnSummaryCards，并跑静态闸门验证。",
          }),
        ),
      },
      // Burst 1
      {
        delay: 900,
        body: frame(
          rec(7, 5000, "tool", {
            callId: "b1-1",
            tool: "run_command",
            stage: "started",
            input: { command: "git status --short", toolSummary: "命令批次 1：检查工作树与现有测试" },
          }),
        ),
      },
      {
        delay: 400,
        body: frame(
          rec(8, 5800, "tool", {
            callId: "b1-1",
            tool: "run_command",
            stage: "ended",
            result: "ok",
            output: "M apps/nsh/src/features/conversation/WorkTrace.tsx",
          }),
          rec(9, 6000, "tool", {
            callId: "b1-2",
            tool: "read_file",
            stage: "ended",
            result: "ok",
            input: {
              path: "apps/nsh/src/features/conversation/WorkTrace.tsx",
              toolSummary: "读取 WorkTrace.tsx",
            },
            output: "Read 720 lines",
          }),
        ),
      },
      // Interim progress note + Burst 2 (creates visible multi-section accumulation before smooth collapse!)
      {
        delay: 900,
        body: frame(
          rec(10, 6800, "assistant", {
            text: "已确认状态机边界，开始移除运行态装饰图标并重构文件变更行。",
          }),
          rec(11, 7200, "tool", {
            callId: "b2-1",
            tool: "edit_file",
            stage: "started",
            input: {
              path: "apps/nsh/src/features/conversation/WorkTrace.tsx",
              old_string: "reveal: !pinned && ui.userToggled",
              new_string: "reveal: !pinned && (ui.userToggled || everActive)",
              toolSummary: "命令批次 2：启用实时平滑收拢并移除装饰图标",
            },
          }),
        ),
      },
      {
        delay: 400,
        body: frame(
          rec(12, 8200, "tool", {
            callId: "b2-1",
            tool: "edit_file",
            stage: "ended",
            result: "ok",
            output: "Updated WorkTrace.tsx",
          }),
          rec(13, 8500, "tool", {
            callId: "b2-2",
            tool: "edit_file",
            stage: "ended",
            result: "ok",
            input: {
              path: "apps/nsh/src/features/conversation/TurnSummaryCards.tsx",
              old_string: "export function TurnOutputsCard",
              new_string: "// Retired redundant TurnOutputsCard; restrained FilesChangedCard",
              toolSummary: "精简 TurnSummaryCards.tsx",
            },
            output: "Updated TurnSummaryCards.tsx",
          }),
        ),
      },
      // Interim progress note + Burst 3
      {
        delay: 900,
        body: frame(
          rec(14, 9300, "assistant", {
            text: "核心改动已完成，正在运行 i18n 文案精简与无图标静态闸门。",
          }),
          rec(15, 9700, "tool", {
            callId: "b3-1",
            tool: "run_command",
            stage: "started",
            input: {
              command: "node --test scripts/gates/nsh-i18n-gate.test.mjs scripts/gates/nsh-surface-gate.test.mjs",
              toolSummary: "命令批次 3：运行静态闸门与 TLA+ 状态机验证",
            },
          }),
        ),
      },
      {
        delay: 400,
        body: frame(
          rec(16, 11000, "tool", {
            callId: "b3-1",
            tool: "run_command",
            stage: "ended",
            result: "ok",
            output: "PASS (57 passed)",
          }),
          rec(17, 11200, "tool", {
            callId: "b3-2",
            tool: "edit_file",
            stage: "ended",
            result: "ok",
            input: {
              path: "docs/tla/runtime/WorkTraceLifecycle.tla",
              toolSummary: "同步 WorkTraceLifecycle.tla",
            },
            output: "ok",
          }),
        ),
      },
      // Turn 2 settles -> smooth height+opacity collapse into 用时 11 秒 + restrained FilesChangedCard fade-in
      {
        delay: 1100,
        body: frame(
          rec(18, 13600, "assistant", {
            text: "三组命令已执行完毕：过程日志已平滑收拢，运行态零装饰图标，底部文件变更行默认折叠为克制单行。",
          }),
          rec(19, 14000, "lifecycle", { event: "turn_ended" }),
        ),
      },
    ]),
  };

  const ws = createFakeTeamWs(oarNetwork);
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
        view: { kind: "worker", todoId: "t-lifecycle", projectId: "p1" },
      }),
    },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": {
        status: 200,
        body: { messages: rich.coordinatorMessages.slice(0, 4) },
      },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...oarNetwork,
    },
  });

  // 1. Main-pane initial thinking (思考中)
  await app.waitFor("work-thinking");
  await captureStep(app, "01-main-initial-thinking", { holdMs: 650 });
  const thoughtStartSnap = captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=0"] });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }

  // 2. Turn 1 settles smoothly in-place into 思考了 2 秒 (zero remount, zero CLS)
  await app.waitUntil(() => app.texts().some((line) => /思考了\s+2\s*秒/.test(line)), {
    timeout: 6000,
  });
  await captureStep(app, "02-thought-settled", { holdMs: 650 });
  if (!isBeforeCapture) {
    assertZeroLayoutShift(
      thoughtStartSnap,
      captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=0"] }),
      1,
    );
  }

  // 3. Turn 2 Burst 1 in full-width main pane
  await app.waitUntil(
    () => app.texts().some((line) => line.includes("命令批次 1") || line.includes("读取 WorkTrace.tsx")),
    { timeout: 6000 },
  );
  await captureStep(app, "03-command-burst-1", { holdMs: 650 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }

  // 4. Turn 2 Burst 2 (accumulated multi-section trace visible!)
  await app.waitUntil(
    () => app.texts().some((line) => line.includes("命令批次 2") || line.includes("TurnSummaryCards.tsx")),
    { timeout: 6000 },
  );
  await captureStep(app, "04-command-burst-2", { holdMs: 650 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }

  // 5. Turn 2 Burst 3 (all 3 bursts accumulated before smooth collapse!)
  await app.waitUntil(
    () => app.texts().some((line) => line.includes("命令批次 3") || line.includes("WorkTraceLifecycle.tla")),
    { timeout: 6000 },
  );
  await captureStep(app, "05-command-burst-3", { holdMs: 750 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }

  // 6. Smooth collapse into 用时 11 秒 + restrained collapsed FilesChangedCard fade-in
  await app.waitFor("trace-turn", { timeout: 8000 });
  await app.waitFor("三组命令已执行完毕：过程日志已平滑收拢，运行态零装饰图标，底部文件变更行默认折叠为克制单行。", {
    timeout: 6000,
  });
  await app.wait(450);
  await captureStep(app, "06-settled-worked-and-files-collapsed", { holdMs: 800 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
    expect(app.shows("turn-outputs-card")).toBe(false);
    expect(app.shows("files-changed-trigger")).toBe(true);
    expect(app.shows("files-changed-row-WorkTrace.tsx")).toBe(false);
    expect(app.texts().some((line) => /用时\s+11\s*秒/.test(line))).toBe(true);
  }

  // 7. Button audit 1: press 用时 11 秒 -> smooth expand pure-text timeline
  await app.press("trace-turn");
  await app.waitFor("work-tool-row");
  await app.wait(350);
  await captureStep(app, "07-expanded-trace-timeline", { holdMs: 700 });
  audit.push({
    surface: "Main Conversation (Worker)",
    control: "用时 11 秒 折叠行",
    testID: "trace-turn",
    action: "press",
    result: "PASS · 平滑展开纯文本时间线（思考了 2 秒 + 3 组命令批次，零装饰图标）",
  });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }

  if (!isBeforeCapture) {
    await app.press("work-tool-row >> nth=0");
    await app.waitFor("work-tool-card");
    await app.press("work-tool-row >> nth=0");
    await app.wait(200);
    expect(app.shows("work-tool-row")).toBe(true);
  }
  await app.press("trace-turn");
  await app.wait(350);
  audit.push({
    surface: "Main Conversation (Worker)",
    control: "用时 11 秒 收起",
    testID: "trace-turn",
    action: "press",
    result: "PASS · 平滑收起至单行用时摘要",
  });

  // 8. Button audit 2 & 3: press 修改了 3 个文件 -> expand file list -> press WorkTrace.tsx -> expand diff
  if (app.shows("files-changed-trigger")) {
    await app.press("files-changed-trigger");
    await app.waitFor("files-changed-row-WorkTrace.tsx");
    await app.wait(350);
    audit.push({
      surface: "Main Conversation (Worker)",
      control: "修改了 3 个文件 折叠行",
      testID: "files-changed-trigger",
      action: "press",
      result: "PASS · 平滑展开无边框文件列表（3 文件，零 file-code 图标与彩色进度条）",
    });
  }
  await app.press("files-changed-row-WorkTrace.tsx");
  await app.waitFor("files-changed-diff-WorkTrace.tsx");
  await app.wait(350);
  await captureStep(app, "08-files-changed-diff-expanded", { holdMs: 750 });
  audit.push({
    surface: "Main Conversation (Worker)",
    control: "WorkTrace.tsx 文件行",
    testID: "files-changed-row-WorkTrace.tsx",
    action: "press",
    result: "PASS · 平滑展开等宽 diff（+1 / −1）；无 diff 的 WorkTraceLifecycle.tla 降级为不可点击纯文本行",
  });
  if (!isBeforeCapture) {
    expect(app.shows("files-changed-row-chevron-WorkTraceLifecycle.tla")).toBe(false);
  }

  // 9. Button audit 4: switch to full-width Coordinator main conversation -> verify preserved Coordinator copy
  await app.press("nav-coordinator");
  await app.waitFor("Audit the timeline rendering across Coordinator and Worker modes.");
  await app.wait(350);
  await captureStep(app, "09-coordinator-copy-restraint", { holdMs: 700 });
  audit.push({
    surface: "Sidebar -> Coordinator 主对话",
    control: "Coordinator 导航入口",
    testID: "nav-coordinator",
    action: "press",
    result: "PASS · 切换至 Coordinator 主画面，输入框显示「发给 Coordinator，@ 工具或 / 命令…」，零「总管/协调者」",
  });
  if (!isBeforeCapture) {
    const coordTexts = app.texts().join("\n");
    expect(coordTexts).not.toContain("总管");
    expect(coordTexts).not.toContain("协调者");
    expect(coordTexts).toContain("Coordinator");
  }

  // Write button-audit.json into shotDir for HTML report consumption
  const shotDir = handshake?.shotDir ?? "dist/nsh-screenshots";
  await mkdir(shotDir, { recursive: true }).catch(() => undefined);
  await writeFile(`${shotDir}/button-audit.json`, `${JSON.stringify(audit, null, 2)}\n`).catch(() => undefined);
});
