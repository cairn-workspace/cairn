import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep, getCapturePhase } from "../capture-steps";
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

test("visual acceptance: copy restraint, zero runtime trace icons, and smooth multi-burst WorkTrace lifecycle", async () => {
  const isBeforeCapture = getCapturePhase() === "before";
  const rich = createRichTimelineFixture({ now: T0 });

  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      {
        id: "t-lifecycle",
        title: "平滑验证 WorkTrace 生命周期",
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

  const ws = createFakeTeamWs({});
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.APPEARANCE]: "light",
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
      "GET *api/oar/sessions/oar-lifecycle-1/records*": {
        status: 200,
        body: {
          records: [
            rec(1, 0, "user", {
              control: "prompt",
              text: "检查 WorkTrace 生命周期：先思考、连续执行三组命令、再统一收拢到思考耗时与总用时。",
            }),
            rec(2, 400, "thinking", {
              text: "**定位 WorkTrace 折叠状态机**\n\n先检查三段命令批次与收起时的高度变化。",
            }),
          ],
          summary: {},
          latestGlobalSeq: 2,
        },
      },
      "GET *api/oar/sessions/oar-lifecycle-1/events*": sse([
        // Turn 1 settles from 思考中 -> 思考了 2 秒 (zero remount, zero CLS)
        {
          delay: 1100,
          body: frame(
            rec(3, 2400, "assistant", {
              text: "已完成方案定位，接下来连续执行三组命令并验证统一收拢。",
            }),
            rec(4, 2600, "lifecycle", { event: "turn_ended" }),
          ),
        },
        // Turn 2 starts: initial thinking -> Burst 1 -> Burst 2 -> Burst 3 -> unified collapse to 用时 10 秒
        {
          delay: 1100,
          body: frame(
            rec(5, 3000, "user", { control: "prompt", text: "开始执行三组命令并核对结果。" }),
            rec(6, 3400, "thinking", {
              text: "先检查工作树状态，再移除装饰图标并运行闸门测试。",
            }),
          ),
        },
        // Burst 1
        {
          delay: 1000,
          body: frame(
            rec(7, 5400, "tool", {
              callId: "b1-1",
              tool: "run_command",
              stage: "started",
              input: { command: "git status --short", toolSummary: "命令批次 1：检查工作树状态" },
            }),
          ),
        },
        {
          delay: 350,
          body: frame(
            rec(8, 6200, "tool", {
              callId: "b1-1",
              tool: "run_command",
              stage: "ended",
              result: "ok",
              output: "M apps/nsh/src/features/conversation/WorkTrace.tsx",
            }),
            rec(9, 6400, "tool", {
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
        // Burst 2
        {
          delay: 1000,
          body: frame(
            rec(10, 7800, "tool", {
              callId: "b2-1",
              tool: "edit_file",
              stage: "started",
              input: {
                path: "apps/nsh/src/features/conversation/WorkTrace.tsx",
                toolSummary: "命令批次 2：移除运行态装饰图标并统一折叠高度",
              },
            }),
          ),
        },
        {
          delay: 350,
          body: frame(
            rec(11, 8800, "tool", {
              callId: "b2-1",
              tool: "edit_file",
              stage: "ended",
              result: "ok",
              output: "Updated WorkTrace.tsx",
            }),
          ),
        },
        // Burst 3
        {
          delay: 1000,
          body: frame(
            rec(12, 10200, "tool", {
              callId: "b3-1",
              tool: "run_command",
              stage: "started",
              input: {
                command: "node --test scripts/gates/nsh-i18n-gate.test.mjs",
                toolSummary: "命令批次 3：运行静态闸门与状态机测试",
              },
            }),
          ),
        },
        {
          delay: 350,
          body: frame(
            rec(13, 11400, "tool", {
              callId: "b3-1",
              tool: "run_command",
              stage: "ended",
              result: "ok",
              output: "PASS (5 passed)",
            }),
          ),
        },
        // Turn 2 settles -> unified collapse to 用时 10 秒
        {
          delay: 1000,
          body: frame(
            rec(14, 12800, "assistant", {
              text: "三组命令已执行完毕：文案精简闸门、运行态无图标规范与平滑收拢过渡全部通过验证。",
            }),
            rec(15, 13000, "lifecycle", { event: "turn_ended" }),
          ),
        },
      ]),
    },
  });

  // 1. Coordinator surface: preserved Coordinator copy (zero 总管 drift)
  await app.waitFor("worker-row-t-lifecycle");
  await captureStep(app, "01-coordinator-copy-restraint", { holdMs: 550 });
  if (!isBeforeCapture) {
    const coordTexts = app.texts().join("\n");
    expect(coordTexts).not.toContain("总管");
    expect(coordTexts).toContain("Coordinator");
  }

  // 2. Turn 1 initial thinking (思考中)
  await app.press("worker-row-t-lifecycle");
  await app.waitFor("work-thinking");
  await captureStep(app, "02-initial-thinking", { holdMs: 550 });
  const thoughtStartSnap = captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=0"] });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }

  // 3. Turn 1 settles smoothly in-place into 思考了 2 秒 (zero CLS)
  await app.waitUntil(() => app.texts().some((line) => /思考了\s+2\s*秒/.test(line)), {
    timeout: 6000,
  });
  await captureStep(app, "03-thought-settled", { holdMs: 550 });
  if (!isBeforeCapture) {
    assertZeroLayoutShift(
      thoughtStartSnap,
      captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=0"] }),
      1,
    );
  }

  // 4. Turn 2 Burst 1
  await app.waitFor("trace-current-step", { timeout: 6000 });
  await app.waitUntil(
    () => app.texts().some((line) => line.includes("命令批次 1") || line.includes("读取 WorkTrace.tsx")),
    { timeout: 6000 },
  );
  await captureStep(app, "04-command-burst-1", { holdMs: 550 });
  const burstSnap = captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=1"] });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }

  // 5. Turn 2 Burst 2
  await app.waitUntil(
    () => app.texts().some((line) => line.includes("命令批次 2")),
    { timeout: 6000 },
  );
  await captureStep(app, "05-command-burst-2", { holdMs: 550 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
    assertZeroLayoutShift(
      burstSnap,
      captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=1"] }),
      1,
    );
  }

  // 6. Turn 2 Burst 3
  await app.waitUntil(
    () => app.texts().some((line) => line.includes("命令批次 3")),
    { timeout: 6000 },
  );
  await captureStep(app, "06-command-burst-3", { holdMs: 550 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
    assertZeroLayoutShift(
      burstSnap,
      captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=1"] }),
      1,
    );
  }

  // 7. Turn 2 unified collapse into 用时 10 秒 (zero CLS, zero double-snap)
  await app.waitFor("trace-turn", { timeout: 8000 });
  await app.waitFor("三组命令已执行完毕：文案精简闸门、运行态无图标规范与平滑收拢过渡全部通过验证。", {
    timeout: 6000,
  });
  await captureStep(app, "07-worked-collapsed", { holdMs: 650 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
    expect(app.texts().some((line) => /用时\s+10\s*秒/.test(line))).toBe(true);
    assertZeroLayoutShift(
      burstSnap,
      captureLayoutSnapshot(app, { siblingTestIds: ["oar-work-group >> nth=1"] }),
      1,
    );
  }

  // 8. Expand 用时 10 秒 -> clean scannable timeline with 思考了 2 秒 + 3 bursts and zero decorative icons
  await app.press("trace-turn");
  await app.waitFor("work-tool-row");
  await captureStep(app, "08-expanded-steps-minimal-icons", { holdMs: 650 });
  if (!isBeforeCapture) {
    expect(app.shows("trace-group-glyph")).toBe(false);
    expect(app.shows("work-tool-mark")).toBe(false);
  }
});
