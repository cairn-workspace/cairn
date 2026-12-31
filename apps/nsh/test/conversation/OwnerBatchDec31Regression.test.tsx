import { expect, test, type StubResponse } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import {
  hasMoreEarlierRecords,
  resolveInitialEarlierCursor,
  resolveNextEarlierCursor,
} from "../../src/lib/record-stream";
import { createTranscriptScrollState, shouldAutoLoadEarlier } from "../../src/lib/transcript-follow";
import { extractChangedFiles, mergeChangedFilesWithPaths } from "../../src/lib/turn-summary";
import { describeTool, groupOarRecords, taskReceiptChangedFiles } from "../../src/lib/work-trace";
import {
  deriveWorkTraceDisclosure,
  reactivateWorkTrace,
  toggleWorkTraceTurn,
} from "../../src/lib/work-trace-disclosure";
import { open } from "../open-app";

const NOW = 1_790_000_000_000;

const rec = (
  sessionId: string,
  globalSeq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
  runEpoch = 1,
): OarStreamRecord => ({
  sessionId,
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at: NOW + globalSeq * 1_000,
  kind,
  payload,
});

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("earlier cursor honors server nextBeforeSeq:null even when first visible globalSeq > 1 and isolates sibling workers", () => {
  const recA = [rec("sA", 5, "assistant", { text: "tail A" })];
  const recB = [rec("sB", 20, "assistant", { text: "tail B" })];

  const initA = resolveInitialEarlierCursor(recA, null);
  const initB = resolveInitialEarlierCursor(recB, 20);
  expect(initA).toEqual({ nextBeforeSeq: null, exhausted: true });
  expect(hasMoreEarlierRecords(recA, initA.nextBeforeSeq, initA.exhausted)).toBe(false);
  expect(initB).toEqual({ nextBeforeSeq: 20, exhausted: false });
  expect(hasMoreEarlierRecords(recB, initB.nextBeforeSeq, initB.exhausted)).toBe(true);

  const stalled = resolveNextEarlierCursor({
    requestedBeforeSeq: 20,
    prevRecords: recB,
    pageRecords: [rec("sB", 20, "assistant", { text: "same" })],
    serverNextBeforeSeq: 20,
  });
  expect(stalled.exhausted).toBe(true);
  expect(stalled.nextBeforeSeq).toBeNull();

  // Sibling A remains untouched
  expect(hasMoreEarlierRecords(recA, initA.nextBeforeSeq, initA.exhausted)).toBe(false);
});

test("scroll auto-load fires once per upward gesture, never loops on inertia, and passes seeded interleaving", () => {
  expect(
    shouldAutoLoadEarlier({
      hasEarlier: true,
      loading: false,
      hasError: false,
      offsetY: 0,
      moved: 0,
      settling: false,
      contentHeight: 2000,
      viewportHeight: 600,
    }),
  ).toBe(false);

  const ctrlA = createTranscriptScrollState("bottom");
  const ctrlB = createTranscriptScrollState("bottom");
  ctrlA.noteViewportHeight(600);
  ctrlA.noteContentHeight(2000);
  ctrlB.noteViewportHeight(600);
  ctrlB.noteContentHeight(2000);
  const bBefore = ctrlB.snapshot();

  const fire = (offsetY: number) =>
    ctrlA.onScroll({
      offsetY,
      viewportHeight: 600,
      contentHeight: 2000,
      farFromLatest: true,
      hasEarlier: true,
      earlierLoading: false,
      earlierError: false,
      running: false,
    }).triggerAutoLoad;

  expect(fire(400)).toBe(false);
  expect(fire(90)).toBe(true);
  ctrlA.beginEarlierPrepend();
  // 10 consecutive inertia events at top while loading / after empty prepend must not re-fire
  for (const y of [80, 70, 60, 50, 40, 30, 20, 10, 5, 0]) {
    expect(fire(y)).toBe(false);
  }
  ctrlA.notifyEarlierPrepended(0);
  for (const y of [20, 10, 5, 0]) {
    expect(fire(y)).toBe(false);
  }
  expect(ctrlB.snapshot()).toEqual(bBefore);

  // Deterministic seeded interleaving
  const rand = mulberry32(20261231);
  let loadsInFlight = 0;
  let offsetY = 500;
  for (let i = 0; i < 200; i += 1) {
    const r = rand();
    if (r < 0.45) {
      offsetY = Math.max(0, offsetY + Math.round((rand() - 0.6) * 180));
      const triggered = fire(offsetY);
      if (triggered) {
        expect(loadsInFlight).toBe(0);
        loadsInFlight = 1;
        ctrlA.beginEarlierPrepend();
      }
    } else if (r < 0.65 && loadsInFlight > 0) {
      if (rand() < 0.5) {
        ctrlA.notifyEarlierPrepended(5);
        ctrlA.consumeEarlierPrepend(2600);
      } else {
        ctrlA.notifyEarlierPrepended(0);
      }
      loadsInFlight = 0;
    } else if (r < 0.8) {
      ctrlA.onUserScrollUp();
    } else {
      ctrlA.cancelEarlierPrepend();
      loadsInFlight = 0;
    }
    expect(loadsInFlight <= 1).toBe(true);
  }
});

test("groupOarRecords deduplicates repeated workspace_checkout events for the same branch across epochs", () => {
  const records = [
    rec("s1", 1, "tool", { type: "workspace_checkout", output: { status: "ok", branch: "cairn/task-demo", baseBranch: "main", cwd: "/repo", reason: null } }, 1),
    rec("s1", 2, "user", { text: "Start task" }, 1),
    rec("s1", 3, "tool", { toolCallId: "t1", name: "read_repo_file", status: "completed", input: { path: "README.md" }, output: "hi" }, 1),
    rec("s1", 4, "assistant", { text: "Round 1 done" }, 1),
    rec("s1", 5, "tool", { type: "workspace_checkout", output: { status: "ok", branch: "cairn/task-demo", baseBranch: "main", cwd: "/repo", reason: null } }, 2),
    rec("s1", 6, "assistant", { text: "Round 2 done" }, 2),
  ];
  const grouped = groupOarRecords(records, false);
  const checkoutSteps = grouped.flatMap((item) =>
    item.kind === "work"
      ? (item.steps ?? []).filter((step) => step.title === "Working dir created")
      : [],
  );
  expect(checkoutSteps).toHaveLength(1);
  expect(checkoutSteps[0]?.command).toBe("cairn/task-demo");
});

test("taskReceiptChangedFiles and mergeChangedFilesWithPaths fill missing edited files without duplicating existing diffs", () => {
  const records = [
    rec("s1", 1, "tool", {
      type: "git_receipt",
      output: {
        branch: "cairn/task-demo",
        headSha: "a".repeat(40),
        ahead: 1,
        files: ["apps/nsh/src/a.ts", "./apps/nsh/src/b.ts"],
        pushed: true,
        reason: null,
      },
    }),
  ];
  const extracted = extractChangedFiles([
    {
      key: "e1",
      kind: "tool",
      title: "Edit",
      tool: "edit",
      command: "apps/nsh/src/a.ts",
      input: "apps/nsh/src/a.ts\n- old\n+ new",
      detail: "ok",
    },
  ]);
  const merged = mergeChangedFilesWithPaths(extracted, taskReceiptChangedFiles(records));
  expect(merged.map((f) => f.path)).toEqual(["apps/nsh/src/a.ts", "apps/nsh/src/b.ts"]);
  expect(merged[0]?.additions).toBe(1);
  expect(merged[0]?.deletions).toBe(1);
  expect(merged[1]?.diffLines).toEqual([]);
});

test("account popover aligns 4 quota columns and shows full label instead of blank reset slot", async () => {
  const future5h = new Date(Date.now() + 4 * 3_600_000).toISOString();
  const future7d = new Date(Date.now() + 2 * 86_400_000).toISOString();
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Mac",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                arch: "arm64",
                accounts: {
                  antigravity: {
                    activeAccountId: "a1",
                    accounts: [
                      {
                        id: "a1",
                        label: "xmon579@gmail.com",
                        identity: "xmon579@gmail.com",
                        plan: "Google AI Pro",
                        state: "signed-in",
                        usage: {
                          updatedAt: Date.now(),
                          windows: [
                            { id: "gemini-5h", scope: { kind: "models", name: "Gemini models" }, durationMs: 18_000_000, usedPercent: 0, resetsAt: future5h },
                            { id: "gemini-weekly", scope: { kind: "models", name: "Gemini models" }, durationMs: 604_800_000, usedPercent: 27.7, resetsAt: future7d },
                            { id: "3p-5h", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 18_000_000, usedPercent: 0 },
                            { id: "3p-weekly", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 604_800_000, usedPercent: 40.1, resetsAt: future7d },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
          chiefThreads: [{ id: "c1", title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-option-m1");
  await app.press("place-option-m1");
  await app.waitFor("account-quota-value-0-a1");
  await app.wait(150);

  const v0 = app.layout("account-quota-value-0-a1")!;
  const v2 = app.layout("account-quota-value-2-a1")!;
  expect(Math.abs(v0.x - v2.x)).toBeLessThanOrEqual(1);
  expect(app.texts().join(" ")).toContain("满额");
});

test("skills section removes blank gap between global instructions and Cairn skills and expands inline action bar", async () => {
  const longDesc = "Drive a native GUI app (macOS, Windows, Linux) via the cua-driver CLI or MCP server; snapshot its accessibility tree, act through snapshot-bound element tokens, native menu paths, exact window geometry, or pixel coordinates, and verify from fresh state.";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          skills: [{ id: "sk-1", name: "cua-driver", description: longDesc, enabled: true }],
        },
      },
      "GET *api/teams/team-demo/archived-skills": { status: 200, body: [] },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("text:Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-skills");
  await app.waitFor("instructions-edit");
  await app.waitFor("skills-group-cairn");
  await app.wait(100);

  const editBox = app.layout("instructions-edit")!;
  const groupBox = app.layout("skills-group-cairn")!;
  const gap = groupBox.y - (editBox.y + editBox.height);
  expect(gap).toBeLessThanOrEqual(48);

  await app.press("skill-more-sk-1");
  await app.waitFor("skill-read-sk-1");
  expect(app.shows("skill-read-sk-1")).toBe(true);
});

test("SideChatTab mounts unified ComposerPlusMenu with MCP connector and dragging UserBubble does not open SelectionCommentOverlay", async () => {
  const USER_TEXT = "这是我自己发出的一条非常长的消息，用来确认拖动选中我的时候不会弹出针对这段话提问浮窗";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: USER_TEXT },
            { id: "a1", role: "assistant", content: "收到，已处理完成。" },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/events*": sse(),
    },
  });
  await app.waitFor(`text:${USER_TEXT}`);
  await app.drag(`text:${USER_TEXT}`, { x: 100 });
  await app.wait(150);
  expect(app.shows("selection-comment")).toBe(false);

  // Open side chat tab via /side-chat command
  await app.type("composer-input", "/side-chat hello");
  await app.keyboard.press("enter");
  await app.waitFor("side-chat-plus-btn");
  await app.press("side-chat-plus-btn");
  await app.waitFor("side-chat-plus-popover");
  expect(app.shows("composer-action-mcp")).toBe(true);
});

test("Item 13: WorkTrace strips leading blank lines, preserves settled turns across wakeups, translates plan tools, and keeps userExpanded", () => {
  // 1. Leading blank lines stripped and turn_ended assistant is NOT absorbed into subsequent wakeup work group
  const records: OarStreamRecord[] = [
    rec("s1", 1, "user", { text: "修一下失败用例" }),
    rec("s1", 2, "tool", { callId: "t1", name: "read_file", stage: "ended", result: "ok", input: { path: "a.ts" } }),
    rec("s1", 3, "assistant", { text: "\n\n已完成 `TurnSummaryCards.tsx` 第一轮检查。" }),
    rec("s1", 4, "lifecycle", { event: "turn_ended" }),
    rec("s1", 5, "tool", { callId: "t2", name: "run_command", stage: "ended", status: "failed", exitCode: 1, durationMs: 13_000, input: { command: "pnpm test" } }),
    rec("s1", 6, "assistant", { text: "\n\n正在检查唯一失败用例。" }),
    rec("s1", 7, "lifecycle", { event: "turn_ended" }),
  ];
  const grouped = groupOarRecords(records, false);
  expect(grouped.map((r) => r.kind)).toEqual(["user", "work", "assistant", "work", "assistant"]);
  const firstReply = grouped[2]!;
  expect(firstReply.text.startsWith("\n")).toBe(false);
  expect(firstReply.text).toBe("已完成 `TurnSummaryCards.tsx` 第一轮检查。");
  expect(grouped[1]!.state).toBeUndefined();
  expect(grouped[3]!.state).toBeUndefined();
  expect(grouped[4]!.text).toBe("正在检查唯一失败用例。");

  // 2. Plan & orchestration tool names translate to human-friendly Chinese/English labels
  expect(describeTool("exit_plan_mode").title).toBe("Update Plan");
  expect(describeTool("enter_plan_mode").title).toBe("Update Plan");
  expect(describeTool("update_steps").title).toBe("Update Steps");
  expect(describeTool("manage_task").title).toBe("Check Background Task");
  expect(describeTool("schedule").title).toBe("Set Schedule");
  expect(describeTool("exit_plan_mode").title).not.toContain("exit_plan_mode");

  // 3. reactivateWorkTrace preserves manual userExpanded across wakeup -> settle
  const expanded = toggleWorkTraceTurn(false);
  expect(expanded.userExpanded).toBe(true);
  const afterReactivate = reactivateWorkTrace(expanded);
  expect(afterReactivate.userExpanded).toBe(true);
  const afterSettle = deriveWorkTraceDisclosure(
    {
      state: undefined,
      hasHeader: false,
      hasLabel: false,
      stepCount: 4,
      didWork: true,
      singleQuietStep: false,
      everActive: true,
    },
    afterReactivate,
  );
  expect(afterSettle.open).toBe(true);
});
