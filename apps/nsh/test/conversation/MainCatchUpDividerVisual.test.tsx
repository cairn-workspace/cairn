import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const T0 = Date.parse("2026-12-31T11:20:00.000Z");

const rec = (
  globalSeq: number,
  atOffsetMs: number,
  kind: string,
  payload: Record<string, unknown>,
) => ({
  sessionId: "oar-catchup-1",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + atOffsetMs,
  kind,
  payload,
});

const CHANGED_FILES = Array.from(
  { length: 40 },
  (_, i) => `- apps/server/src/example/module-${i}.ts`,
).join("\n");

const LEGACY_CATCH_UP_PROMPT = [
  "The owner asked to merge this task, but `main` moved after you finished and your branch no longer merges cleanly with it. Catch your work up first; the merge runs after you finish.",
  "",
  "`main` is now at 76d73dd762b9410af0c9b195b930c962fb014193. Its new commits:",
  "- fix(server): keep task credentials fresh (#8975)",
  "- refactor(coordinator): simplify tool surface (#8976)",
  "",
  "Files `main` changed:",
  CHANGED_FILES,
  "",
  "Files that conflict with your branch:",
  "- apps/nsh/src/features/conversation/ConversationMessageParts.tsx",
  "- apps/nsh/src/lib/work-trace.ts",
  "",
  "1. Run `git fetch origin main`, then `git merge FETCH_HEAD`. Never rebase, reset or force-push.",
  "2. Resolve each conflict so your task's intended effect still holds on top of what `main` changed.",
  "3. Rerun the checks your change touched.",
  "4. Commit the merge, then push your task branch.",
].join("\n");

test("what Cairn sends to a task is a divider, not a message", async () => {
  const handshake = await resolveActiveHandshake();
  const isBeforeCapture = handshake?.phase === "before" || getCapturePhase() === "before";

  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      {
        id: "t-catchup",
        title: "页面排版重排与空内容清理",
        projectId: "p1",
        section: "working",
        phase: "building",
        seqNum: 55,
        sourceRef: "chief:coord-1",
        oarSessionId: "oar-catchup-1",
      },
    ],
    machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };

  const records = [
    rec(1, 0, "user", {
      control: "prompt",
      origin: { kind: "user", source: "owner" },
      text: "帮我优化页面排版并清理空内容。",
    }),
    rec(2, 2_000, "assistant", {
      text: "已完成页面排版调整并提交分支，等待合并。",
    }),
    rec(3, 4_000, "user", {
      origin: { kind: "user", source: "coordinator" },
      clientMessageId: "steer-followup-oar-catchup-1-real-coord",
      text: [
        "[Forwarded verbatim from the owner]",
        "> 顺便检查一下卡片圆角一致性",
        "[End of forwarded owner message]",
        "",
        "[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]",
        "优先检查 EventDivider 与现有卡片的圆角 token。",
        "[End of Coordinator briefing]",
      ].join("\n"),
    }),
    rec(4, 6_000, "assistant", {
      text: "已确认圆角统一使用 rounded-[12px]。",
    }),
    rec(5, 8_000, "user", {
      origin: "coordinator",
      clientMessageId: "main-catch-up-76d73dd762b9410af0c9b195b930c962fb014193-ship_1",
      text: LEGACY_CATCH_UP_PROMPT,
    }),
    rec(6, 10_000, "assistant", {
      text: "正在同步主干并解决冲突。",
    }),
    rec(7, 12_000, "user", {
      origin: "system",
      clientMessageId: "schedule-watch-1-1798791070261",
      text: "Scheduled follow-up you set earlier:\n\n盯守 PR #8877 的 CI 与合并队列\n\nFailed checks on PR #8877: verify-core.",
    }),
    rec(8, 14_000, "assistant", {
      text: "检查失败来自一次旧运行，已重新触发。",
    }),
  ];

  const ws = createFakeTeamWs({});
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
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
        view: { kind: "worker", todoId: "t-catchup", projectId: "p1" },
      }),
    },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-catchup-1/records*": {
        status: 200,
        body: { records, summary: {}, latestGlobalSeq: 8 },
      },
      "GET *api/oar/sessions/oar-catchup-1/events*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        parts: [],
        open: true,
      } satisfies StubResponse,
    },
  });

  await app.waitUntil(() => app.texts().some((line) => line.includes("已重新触发")), {
    timeout: 6000,
  });
  await captureStep(app, "01-timeline-default", { holdMs: 1800 });

  if (!isBeforeCapture) {
    expect(app.shows("oar-system-input-main-catch-up")).toBe(true);
    expect(app.texts().some((line) => line.includes("主干已更新，正在合并冲突并同步分支"))).toBe(true);
    expect(app.shows("oar-system-input-schedule")).toBe(true);
    expect(app.texts().some((line) => line.includes("自动跟进：盯守 PR #8877 的 CI 与合并队列"))).toBe(true);
    expect(app.texts().some((line) => line.includes("Scheduled follow-up you set earlier"))).toBe(false);
    expect(app.count("coordinator-message-origin")).toBe(1);
    expect(app.texts().some((line) => line.includes("Files `main` changed:"))).toBe(false);

    const beforeSnap = captureLayoutSnapshot(app, {
      siblingTestIds: ["oar-system-input-main-catch-up"],
    });
    const detailBtn = "oar-system-input-detail-oar-catchup-1-1-5";
    expect(app.shows(detailBtn)).toBe(true);
    await app.press(detailBtn);
    await app.waitFor("oar-system-input-card-oar-catchup-1-1-5");
    expect(app.texts().some((line) => line.includes("git fetch origin main"))).toBe(true);
    const expandedCardRect = app.layout("oar-system-input-card-oar-catchup-1-1-5");
    expect(expandedCardRect).not.toBeNull();
    const expandedDividerRect = app.layout("oar-system-input-main-catch-up");
    const beforeDividerRect = beforeSnap.siblings["oar-system-input-main-catch-up"];
    expect(expandedDividerRect).not.toBeNull();
    expect(Math.abs(expandedDividerRect!.x - beforeDividerRect!.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(expandedDividerRect!.width - beforeDividerRect!.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(expandedDividerRect!.height - beforeDividerRect!.height)).toBeLessThanOrEqual(1);
    await captureStep(app, "02-detail-expanded", { holdMs: 1600 });

    await app.press(detailBtn);
    await app.waitUntil(() => !app.shows("oar-system-input-card-oar-catchup-1-1-5"), {
      timeout: 3000,
    });
    assertZeroLayoutShift(
      beforeSnap,
      captureLayoutSnapshot(app, { siblingTestIds: ["oar-system-input-main-catch-up"] }),
      1,
    );
    await captureStep(app, "03-detail-collapsed", { holdMs: 1000 });
  } else {
    expect(app.texts().some((line) => line.includes("The owner asked to merge this task"))).toBe(
      true,
    );
    await captureStep(app, "02-before-hold", { holdMs: 2200 });
  }
});
