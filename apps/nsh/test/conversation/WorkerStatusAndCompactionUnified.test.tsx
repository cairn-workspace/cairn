import { expect, test } from "nsh/test";
import {
  buildConversationFindBlocks,
  buildConversationReadLines,
} from "../../src/features/conversation/conversation-timeline";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const T0 = Date.parse("2026-12-31T07:25:00.000Z");

const rec = (
  runEpoch: number,
  globalSeq: number,
  offsetMs: number,
  kind: string,
  payload: Record<string, unknown>,
) => ({
  sessionId: "oar-unified-1",
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + offsetMs,
  kind,
  payload,
});

test("Worker transcript unifies multi-edit FilesChangedCard, account_switch, compaction, and Antigravity quota divider without leaks or ghost durations", async () => {
  const shipPrompt = "Land the owner-approved changes on branch `cairn/task-unified` into base branch `main`.";
  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      {
        id: "t-unified",
        title: "状态与摘要统一验收",
        projectId: "p1",
        section: "resolved",
        phase: "done",
        seqNum: 61,
        sourceRef: "chief:coord-1",
        oarSessionId: "oar-unified-1",
        execution: { runtime: "antigravity", machineId: "m1" },
      },
    ],
    machines: [
      {
        id: "m1",
        name: "Mac",
        online: true,
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: "acct-b",
              accounts: [
                { id: "acct-a", label: "xmon579@gmail.com", state: "limited", paused: false },
                { id: "acct-b", label: "9xmon128@gmail.com", state: "signed-in", paused: false },
              ],
            },
          },
        },
      },
    ],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };

  const oarNetwork = {
    "GET *api/oar/sessions/oar-unified-1/records*": {
      status: 200,
      body: {
        records: [
          rec(1, 1, 0, "user", { clientMessageId: "ship-1", text: shipPrompt }),
          rec(1, 2, 1000, "tool", {
            callId: "e1",
            tool: "edit_file",
            stage: "started",
            input: JSON.stringify({
              Path: "apps/nsh/src/features/conversation/SummaryMarkdownDivider.tsx",
              Edits: [
                { Target: "const a = 1;\nconst b = 2;", Replacement: "const a = 1;\nconst b = 3;\nconst c = 4;" },
              ],
            }),
          }),
          rec(1, 3, 1200, "tool", { callId: "e1", stage: "ended", result: "ok" }),
          rec(1, 4, 1500, "tool", {
            callId: "e2",
            tool: "edit_file",
            stage: "started",
            input: JSON.stringify({
              Path: "apps/nsh/src/lib/work-trace.ts",
              Edits: [{ Target: "oldLine", Replacement: "newLine" }],
            }),
          }),
          rec(1, 5, 1600, "tool", { callId: "e2", stage: "ended", result: "ok" }),
          rec(1, 6, 4000, "assistant", {
            text: "已完成两处文件修复。\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n",
          }),
          rec(1, 7, 5000, "lifecycle", {
            event: "compaction",
            trigger: "context_threshold",
            summary: "### 压缩摘要\n- 已修复多处编辑 diff 统计与跨 epoch 幽灵耗时。",
            entries: 16,
          }),
          rec(1, 8, 6000, "error", {
            event: "turn_ended",
            outcome: "failed",
            failure: "quota",
            reason: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n",
            resetsAt: "2026-12-31T10:49:02.456Z",
          }),
          rec(1, 9, 7000, "lifecycle", {
            event: "account_switch",
            state: "switched",
            vendor: "antigravity",
            fromAccountId: "acct-a",
            toAccountId: "acct-b",
            fromLabel: "xmon579@gmail.com",
            toLabel: "9xmon128@gmail.com",
            machineName: "Mac",
            automatic: true,
            summary: "### 切号交接\n- 主账号触发额度上限，已自动切至备用账号继续。",
            limitReason: "Individual quota reached. Resets in 2h48m19s.",
          }),
          rec(2, 10, 2_130_000, "tool", {
            type: "workspace_checkout",
            stage: "ended",
            result: "ok",
            output: { branch: "cairn/task-unified", baseBranch: "main", cwd: "/tmp/wt", status: "ok" },
          }),
          rec(2, 11, 2_131_000, "user", { control: "prompt", input: shipPrompt }),
          rec(2, 12, 2_132_000, "tool", { callId: "r1", tool: "run_command", stage: "started", input: { CommandLine: "git status" } }),
          rec(2, 13, 2_133_000, "tool", { callId: "r1", stage: "ended", result: "ok", output: "clean" }),
          rec(2, 14, 2_136_000, "error", {
            event: "turn_ended",
            outcome: "failed",
            failure: "quota",
            reason: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n",
            resetsAt: "2026-12-31T10:49:02.456Z",
          }),
        ],
        summary: {},
        latestGlobalSeq: 14,
      },
    },
    "GET *api/oar/sessions/oar-unified-1/events*": {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: ": open\n\n",
      parts: [],
      open: true,
    },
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
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: bootstrap,
      }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "worker", todoId: "t-unified", projectId: "p1" },
      }),
    },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...oarNetwork,
    },
  });

  const activeHs = await resolveActiveHandshake();
  const isBefore = (activeHs?.phase ?? getCapturePhase()) === "before";

  await app.waitUntil(() => app.texts().join(" ").includes("已完成两处文件修复"));
  await app.waitFor("files-changed-trigger");
  if (!isBefore) {
    await app.waitFor("compaction-divider-oar-unified-1-1-7");
    await app.waitFor("account-switched-oar-unified-1-1-9");
    await app.waitFor("oar-error-divider");
  }

  await captureStep(app, "01-unified-collapsed");

  const layoutOpts = {
    siblingTestIds: [
      "files-changed-trigger",
      "compaction-divider-oar-unified-1-1-7",
      "account-switched-oar-unified-1-1-9",
      "oar-error-divider",
    ],
    actionButtonTestIds: [
      "id:compaction-toggle-oar-unified-1-1-7",
      "id:recap-toggle-oar-unified-1-1-9",
      "id:oar-error-detail-oar-unified-1-2-14",
    ],
  };
  let restingSnap: ReturnType<typeof captureLayoutSnapshot> | null = null;

  if (!isBefore) {
    const collapsedText = app.texts().join(" ");
    expect(collapsedText).toContain("修改了 2 个文件");
    expect(collapsedText).toContain("+3");
    expect(collapsedText).toContain("−2");
    expect(collapsedText).toContain("上下文已压缩");
    expect(collapsedText).toContain("xmon579@gmail.com");
    expect(collapsedText).toContain("9xmon128@gmail.com");
    expect(collapsedText).toContain("Antigravity 的额度用完了");
    expect(collapsedText).not.toContain("⚠ Individual quota reached");
    expect(collapsedText).not.toContain("35 分 29 秒");
    expect(collapsedText).not.toContain("处理失败");
    expect((collapsedText.match(/用时\s+4\s*秒/g) ?? []).length).toBe(2);
    expect(collapsedText.split(shipPrompt).length - 1).toBe(1);

    const bubbleRect = app.layout("assistant-bubble");
    const triggerRect = app.layout("files-changed-trigger");
    expect(bubbleRect).not.toBeNull();
    expect(triggerRect).not.toBeNull();
    if (bubbleRect && triggerRect) {
      expect(triggerRect.y + triggerRect.height).toBeLessThanOrEqual(bubbleRect.y + bubbleRect.height + 2);
    }

    restingSnap = captureLayoutSnapshot(app, layoutOpts);
    await app.hover("id:compaction-toggle-oar-unified-1-1-7");
    await app.wait(120);
    const hoverSnap = captureLayoutSnapshot(app, layoutOpts);
    assertZeroLayoutShift(restingSnap, hoverSnap, 1);
  }

  await app.press("files-changed-trigger");
  await app.wait(180);
  if (!isBefore) {
    await app.waitFor("files-changed-row-SummaryMarkdownDivider.tsx");
    await app.press("files-changed-row-SummaryMarkdownDivider.tsx");
    await app.waitFor("files-changed-diff-SummaryMarkdownDivider.tsx");
    await app.press("compaction-toggle-oar-unified-1-1-7");
    await app.waitFor("summary-card-oar-unified-1-1-7");
    await app.press("recap-toggle-oar-unified-1-1-9");
    await app.waitFor("summary-card-oar-unified-1-1-9");
    await app.press("oar-error-detail-oar-unified-1-2-14");
    await app.waitFor("oar-error-detail-card-oar-unified-1-2-14");
    await app.hover("files-changed-row-work-trace.ts");
    await app.wait(150);
    const cardRect = app.layout("files-changed-card");
    const rowRect = app.layout("files-changed-row-work-trace.ts");
    expect(cardRect).not.toBeNull();
    expect(rowRect).not.toBeNull();
    if (cardRect && rowRect) {
      expect(rowRect.x).toBeLessThanOrEqual(cardRect.x - 6);
    }
  } else if (app.shows("files-changed-row-work-trace.ts")) {
    await app.hover("files-changed-row-work-trace.ts");
    await app.wait(150);
  }

  await captureStep(app, "02-unified-expanded");

  if (!isBefore && restingSnap) {
    await app.press("summary-copy-oar-unified-1-1-7");
    await app.press("summary-copy-oar-unified-1-1-9");
    await app.press("oar-error-copy-oar-unified-1-2-14");
    await app.wait(100);

    await app.press("oar-error-detail-oar-unified-1-2-14");
    await app.press("recap-toggle-oar-unified-1-1-9");
    await app.press("compaction-toggle-oar-unified-1-1-7");
    await app.press("files-changed-trigger");
    await app.wait(250);
    const roundtripSnap = captureLayoutSnapshot(app, layoutOpts);
    assertZeroLayoutShift(restingSnap, roundtripSnap, 1);
    expect(app.texts().join(" ").split(shipPrompt).length - 1).toBe(1);
  } else {
    await app.press("files-changed-trigger");
    await app.wait(250);
  }
});

test("ConversationSurface renders richTimelineFixture and conversation-timeline indexes account_switch and compaction", async () => {
  const fixture = createRichTimelineFixture({ now: T0 });
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      ...fixture.network,
    },
  });

  await app.waitFor("conversation-surface-main");
  expect(app.shows("conversation-surface-main")).toBe(true);

  const groupedOar = [
    {
      key: "sw-1",
      kind: "account_switch" as const,
      text: "",
      accountSwitch: {
        vendor: "antigravity" as const,
        fromAccountId: "acct-a",
        toAccountId: "acct-b",
        fromLabel: "a@cairn.test",
        toLabel: "b@cairn.test",
        machineName: "Mac",
        automatic: true,
      },
    },
    {
      key: "cp-1",
      kind: "compaction" as const,
      text: "",
      compaction: {
        kind: "compaction" as const,
        firstKept: "",
        entries: 12,
        boundaryAt: T0,
        summaryText: "Compacted summary",
      },
    },
  ];
  const findBlocks = buildConversationFindBlocks({
    mode: "worker",
    groupedOar,
    visibleMessages: [],
  });
  expect(findBlocks.map((b) => b.key)).toEqual(["sw-1:text-0", "cp-1:text-0"]);
  expect(findBlocks[0]?.text).toContain("a@cairn.test");
  expect(findBlocks[0]?.text).toContain("b@cairn.test");

  const readLines = buildConversationReadLines({
    mode: "worker",
    groupedOar,
    visibleMessages: [],
  });
  expect(readLines).toHaveLength(2);
  expect(readLines[0]?.text).toContain("a@cairn.test");
  expect(readLines[0]?.text).toContain("b@cairn.test");
});
