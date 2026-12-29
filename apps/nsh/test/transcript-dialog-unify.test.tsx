import { expect, test } from "nsh/test";
import { workspaceCheckoutStreamPayload } from "../../../packages/shared/src/records/stream-workspace-checkout";
import { GIT_RECEIPT_STREAM_TYPE } from "../../../packages/shared/src/records/stream";
import {
  oarEntryGroupState,
  shouldShowChiefTimeDivider,
  shouldShowTurnTimeDivider,
} from "../src/lib/message-grouping";
import {
  AUTO_LOAD_TOP_PX,
  computePrependScrollOffset,
  computeReplyTopScrollTarget,
  createTranscriptScrollState,
  latestTurnReplyKey,
  shouldAutoLoadEarlier,
} from "../src/lib/transcript-follow";
import { groupOarRecords, taskCheckoutBranch } from "../src/lib/work-trace";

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

test("workspace_checkout ok is filtered from work turns and feeds taskCheckoutBranch before git_receipt; failed turns into error", () => {
  const okCheckout = workspaceCheckoutStreamPayload({
    branch: "cairn/task-abc",
    baseBranch: "main",
    cwd: "/tmp/ws/task-abc",
    status: "ok",
    reason: null,
  });
  const records = [
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      at: 1000,
      kind: "tool" as const,
      payload: okCheckout,
    },
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 2,
      globalSeq: 2,
      at: 2000,
      kind: "user" as const,
      payload: { text: "审查 Cairn 评测系统", origin: "coordinator" },
    },
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 3,
      globalSeq: 3,
      at: 3000,
      kind: "tool" as const,
      payload: {
        type: GIT_RECEIPT_STREAM_TYPE,
        name: "git_receipt",
        stage: "ended",
        result: "ok",
        output: {
          branch: "fallback/branch",
          headSha: "1111111111111111111111111111111111111111",
          ahead: 1,
          files: ["a.ts"],
          pushed: false,
          reason: null,
        },
      },
    },
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 4,
      globalSeq: 4,
      at: 4000,
      kind: "assistant" as const,
      payload: { text: "已完成初步检查。" },
    },
  ];
  const grouped = groupOarRecords(records, false);
  expect(grouped.map((g) => g.kind)).toEqual(["user", "assistant"]);
  expect(taskCheckoutBranch(records)).toBe("cairn/task-abc");

  const failedCheckout = workspaceCheckoutStreamPayload({
    branch: "cairn/task-bad",
    baseBranch: "main",
    cwd: null,
    status: "failed",
    reason: "repository not found",
  });
  const failedGrouped = groupOarRecords(
    [
      {
        sessionId: "s2",
        runEpoch: 1,
        oarSeq: 1,
        globalSeq: 1,
        at: 1000,
        kind: "tool",
        payload: failedCheckout,
      },
    ],
    false,
  );
  expect(failedGrouped.map((g) => g.kind)).toEqual(["error"]);
  expect(failedGrouped[0]?.text).toBe("repository not found");
});

test("turn-based time dividers never split user -> work(用时) -> assistant and measure next gap from work end", () => {
  const base = new Date(2026, 11, 28, 9, 25, 0, 0).getTime();
  const entries = [
    { kind: "user", sender: "coordinator", at: base },
    { kind: "work", at: base + 2_000, durationMs: 8 * 60_000 },
    { kind: "assistant", at: base + 8 * 60_000 + 3_000 },
    { kind: "user", at: base + 9 * 60_000 },
    { kind: "work", at: base + 9 * 60_000 + 1_000, durationMs: 6 * 60_000 },
    { kind: "user", at: base + 16 * 60_000 },
    { kind: "user", at: base + 25 * 60_000 },
  ];
  expect(entries.map((_, i) => oarEntryGroupState(entries, i, true).showDivider)).toEqual([
    false,
    false,
    false,
    false,
    false,
    false,
    true,
  ]);
  expect(shouldShowTurnTimeDivider(entries[1], entries[2])).toBe(false);
  expect(
    shouldShowTurnTimeDivider(
      { kind: "approval", at: base },
      { kind: "work", at: base + 7 * 60_000 },
    ),
  ).toBe(false);
  expect(
    shouldShowTurnTimeDivider(
      { kind: "assistant", at: base },
      { kind: "work", at: base + 7 * 60_000 },
    ),
  ).toBe(false);
  expect(
    shouldShowTurnTimeDivider(
      { kind: "work", state: "active", at: base },
      { kind: "user", at: base + 7 * 60_000 },
    ),
  ).toBe(false);
  expect(
    shouldShowTurnTimeDivider(
      { kind: "work", at: base, durationMs: 60_000 },
      { kind: "user", at: base + 7 * 60_000 },
    ),
  ).toBe(true);
  expect(
    shouldShowChiefTimeDivider(
      { role: "user", at: base },
      { role: "assistant", at: base + 10 * 60_000 },
    ),
  ).toBe(false);
  expect(
    shouldShowChiefTimeDivider(
      { role: "assistant", at: base },
      { role: "user", at: base + 6 * 60_000 },
    ),
  ).toBe(true);
});

test("top-of-reply keeps re-anchoring while streaming reply grows until settled, then stops", () => {
  const ctrl = createTranscriptScrollState("top-of-reply");
  ctrl.onScroll({
    offsetY: 0,
    viewportHeight: 600,
    contentHeight: 700,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrl.onReplyKey("reply-1").shouldAnchorReplyTop).toBe(true);
  expect(ctrl.noteContentHeight(700).pendingReplyKey).toBe("reply-1");
  expect(ctrl.noteContentHeight(1400).pendingReplyKey).toBe("reply-1");
  ctrl.markReplyAnchorSettled(true);
  expect(ctrl.noteContentHeight(2400).pendingReplyKey).toBeNull();
  expect(
    ctrl.shouldFollowBottomLayout({
      running: true,
      composerResized: false,
      widthResized: false,
      moved: 1000,
    }),
  ).toBe(false);

  // Manual scroll up clears reply anchor so growth no longer scrolls
  const ctrlManual = createTranscriptScrollState("top-of-reply");
  ctrlManual.onScroll({
    offsetY: 200,
    viewportHeight: 600,
    contentHeight: 1000,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrlManual.onReplyKey("reply-2").shouldAnchorReplyTop).toBe(true);
  ctrlManual.onScroll({
    offsetY: 120,
    viewportHeight: 600,
    contentHeight: 1000,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrlManual.noteContentHeight(1800).pendingReplyKey).toBeNull();
});

test("latestTurnReplyKey never re-anchors an earlier turn reply after a turn-2 send", () => {
  expect(
    latestTurnReplyKey(
      [
        { kind: "user", key: "user-1" },
        { kind: "assistant", key: "assistant-1" },
      ],
      false,
    ),
  ).toBe("assistant-1");
  expect(
    latestTurnReplyKey(
      [
        { kind: "user", key: "user-1" },
        { kind: "assistant", key: "assistant-1" },
      ],
      true,
    ),
  ).toBeNull();
  expect(
    latestTurnReplyKey(
      [
        { kind: "user", key: "user-1" },
        { kind: "assistant", key: "assistant-1" },
        { kind: "user", key: "user-2" },
      ],
      false,
    ),
  ).toBeNull();
  expect(
    latestTurnReplyKey(
      [
        { kind: "user", key: "user-1" },
        { kind: "assistant", key: "assistant-1" },
        { kind: "user", key: "user-2" },
        { kind: "work", key: "work-2" },
      ],
      false,
    ),
  ).toBeNull();
  expect(
    latestTurnReplyKey(
      [
        { kind: "user", key: "user-1" },
        { kind: "assistant", key: "assistant-1" },
        { kind: "user", key: "user-2" },
        { kind: "work", key: "work-2" },
        { kind: "assistant", key: "assistant-2" },
      ],
      false,
    ),
  ).toBe("assistant-2");

  // Controller must not re-anchor assistant-1 after onSend(), then anchors assistant-2 once it arrives
  const ctrl = createTranscriptScrollState("top-of-reply");
  const turn1Items = [
    { kind: "user", key: "user-1" },
    { kind: "assistant", key: "assistant-1" },
  ];
  expect(ctrl.onReplyKey(latestTurnReplyKey(turn1Items, false)).shouldAnchorReplyTop).toBe(true);
  ctrl.onSend();
  expect(ctrl.onReplyKey(latestTurnReplyKey(turn1Items, true)).shouldAnchorReplyTop).toBe(false);
  expect(ctrl.snapshot().anchoredReplyKey).toBeNull();
  const turn2Pending = [...turn1Items, { kind: "user", key: "user-2" }, { kind: "work", key: "work-2" }];
  expect(ctrl.onReplyKey(latestTurnReplyKey(turn2Pending, false)).shouldAnchorReplyTop).toBe(false);
  const turn2Replied = [...turn2Pending, { kind: "assistant", key: "assistant-2" }];
  expect(ctrl.onReplyKey(latestTurnReplyKey(turn2Replied, false)).shouldAnchorReplyTop).toBe(true);
  expect(ctrl.snapshot().anchoredReplyKey).toBe("assistant-2");
});

test("scroll helpers compute top-of-reply target, prepend anchor, and auto-load gating", () => {
  expect(
    computeReplyTopScrollTarget({
      replyContentY: 1200,
      topInset: 64,
      contentHeight: 2400,
      viewportHeight: 600,
    }),
  ).toBe(1136);
  expect(
    computeReplyTopScrollTarget({
      replyContentY: 500,
      topInset: 64,
      contentHeight: 800,
      viewportHeight: 600,
    }),
  ).toBe(200);
  expect(
    computePrependScrollOffset({
      prevOffsetY: 40,
      prevContentHeight: 1200,
      nextContentHeight: 1900,
    }),
  ).toBe(740);
  expect(
    shouldAutoLoadEarlier({
      hasEarlier: true,
      loading: false,
      hasError: false,
      offsetY: AUTO_LOAD_TOP_PX - 10,
      moved: -12,
      settling: false,
      contentHeight: 1200,
      viewportHeight: 600,
    }),
  ).toBe(true);
  expect(
    shouldAutoLoadEarlier({
      hasEarlier: true,
      loading: true,
      hasError: false,
      offsetY: 0,
      moved: -10,
      settling: false,
      contentHeight: 1200,
      viewportHeight: 600,
    }),
  ).toBe(false);
  expect(
    shouldAutoLoadEarlier({
      hasEarlier: true,
      loading: false,
      hasError: true,
      offsetY: 0,
      moved: -10,
      settling: false,
      contentHeight: 1200,
      viewportHeight: 600,
    }),
  ).toBe(false);
});

test("seeded randomized interleaving preserves scroll invariants with two isolated sibling controllers", () => {
  const rand = mulberry32(20261228);
  const ctrlA = createTranscriptScrollState("top-of-reply");
  const ctrlB = createTranscriptScrollState("bottom");

  let earlierLoadingA = false;
  let earlierErrorA = false;
  let replySeq = 0;

  // Snapshot B before mutating A to confirm sibling isolation
  const bInitial = ctrlB.snapshot();
  ctrlA.onTraceHold();
  expect(ctrlA.snapshot().held).toBe(true);
  expect(ctrlA.snapshot().pinned).toBe(false);
  expect(ctrlB.snapshot()).toEqual(bInitial);

  ctrlA.reset({ pinned: true, held: false });
  ctrlA.noteContentHeight(1600);

  for (let step = 0; step < 300; step++) {
    const action = Math.floor(rand() * 9);
    const snapA = ctrlA.snapshot();
    if (action === 0) {
      const nextY = Math.max(0, snapA.lastOffsetY - 120);
      const res = ctrlA.onScroll({
        offsetY: nextY,
        viewportHeight: 600,
        contentHeight: Math.max(1200, snapA.lastContentHeight || 1600),
        farFromLatest: true,
        hasEarlier: true,
        earlierLoading: earlierLoadingA,
        earlierError: earlierErrorA,
        running: rand() > 0.5,
      });
      if (earlierLoadingA || earlierErrorA) {
        expect(res.triggerAutoLoad).toBe(false);
      }
      if (res.triggerAutoLoad) {
        earlierLoadingA = true;
        ctrlA.beginEarlierPrepend();
      }
    } else if (action === 1) {
      const ch = Math.max(1200, snapA.lastContentHeight || 1600);
      ctrlA.onScroll({
        offsetY: ch - 600,
        viewportHeight: 600,
        contentHeight: ch,
        farFromLatest: false,
        hasEarlier: true,
        earlierLoading: earlierLoadingA,
        earlierError: earlierErrorA,
        running: false,
      });
    } else if (action === 2 && earlierLoadingA) {
      const anchor = ctrlA.snapshot().prependAnchor;
      const delta = 300;
      if (anchor) {
        const nextOffset = ctrlA.consumeEarlierPrepend(anchor.prevContentHeight + delta);
        if (nextOffset !== null) {
          expect(nextOffset).toBe(anchor.prevOffsetY + delta);
        }
      }
      earlierLoadingA = false;
      earlierErrorA = false;
    } else if (action === 3 && earlierLoadingA) {
      ctrlA.cancelEarlierPrepend();
      earlierLoadingA = false;
      earlierErrorA = true;
    } else if (action === 4 && earlierErrorA) {
      earlierErrorA = false;
      earlierLoadingA = true;
      ctrlA.beginEarlierPrepend();
    } else if (action === 5) {
      ctrlA.onTraceHold();
      const heldSnap = ctrlA.snapshot();
      expect(heldSnap.held).toBe(true);
      expect(heldSnap.pinned).toBe(false);
      expect(
        ctrlA.shouldFollowBottomLayout({
          running: true,
          composerResized: false,
          widthResized: false,
          moved: 50,
        }),
      ).toBe(false);
    } else if (action === 6) {
      replySeq += 1;
      const wasHeld = ctrlA.snapshot().held;
      const wasPinned = ctrlA.snapshot().pinned;
      const { shouldAnchorReplyTop } = ctrlA.onReplyKey(`reply-${replySeq}`);
      if (wasHeld || !wasPinned) {
        expect(shouldAnchorReplyTop).toBe(false);
      }
    } else if (action === 7) {
      ctrlA.onSend();
      expect(ctrlA.snapshot().pinned).toBe(true);
      expect(ctrlA.snapshot().held).toBe(false);
    } else {
      // top-of-reply controller must never force bottom layout follow
      expect(
        ctrlA.shouldFollowBottomLayout({
          running: true,
          composerResized: true,
          widthResized: true,
          moved: 80,
        }),
      ).toBe(false);
    }

    // Sibling B remains strictly isolated throughout A's mutations
    expect(ctrlB.snapshot().mode).toBe("bottom");
    expect(ctrlB.snapshot().pinned).toBe(true);
    expect(ctrlB.snapshot().held).toBe(false);
  }
});

test("bottom follow mode never anchors reply top during streaming growth and preserves user upward scroll hold", () => {
  const ctrl = createTranscriptScrollState("bottom");

  expect(ctrl.onReplyKey("reply-1")).toEqual({ shouldAnchorReplyTop: false });
  expect(ctrl.noteContentHeight(600)).toEqual({ pendingReplyKey: null });
  expect(ctrl.snapshot().pinned).toBe(true);
  expect(ctrl.snapshot().held).toBe(false);

  const r1 = ctrl.onScroll({
    offsetY: 200,
    viewportHeight: 400,
    contentHeight: 600,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(r1.grewWhilePinnedBottom).toBe(true);

  expect(ctrl.onReplyKey("reply-2")).toEqual({ shouldAnchorReplyTop: false });
  expect(ctrl.noteContentHeight(1100)).toEqual({ pendingReplyKey: null });

  const r2 = ctrl.onScroll({
    offsetY: 200,
    viewportHeight: 400,
    contentHeight: 1100,
    farFromLatest: true,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(r2.grewWhilePinnedBottom).toBe(true);
  expect(ctrl.snapshot().pinned).toBe(true);
  expect(ctrl.snapshot().held).toBe(false);

  const rUp = ctrl.onScroll({
    offsetY: 120,
    viewportHeight: 400,
    contentHeight: 1100,
    farFromLatest: true,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(rUp.grewWhilePinnedBottom).toBe(false);
  expect(ctrl.snapshot().held).toBe(true);
  expect(ctrl.snapshot().pinned).toBe(false);

  const rAfterHold = ctrl.onScroll({
    offsetY: 120,
    viewportHeight: 400,
    contentHeight: 1600,
    farFromLatest: true,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(rAfterHold.grewWhilePinnedBottom).toBe(false);
  expect(ctrl.snapshot().held).toBe(true);
  expect(ctrl.snapshot().pinned).toBe(false);

  ctrl.onJumpToLatest();
  expect(ctrl.snapshot().pinned).toBe(true);
  expect(ctrl.snapshot().held).toBe(false);
});
