import { expect, test } from "nsh/test";
import { createTranscriptScroller } from "../src/lib/transcript-pane";
import { createTranscriptScrollState } from "../src/lib/transcript-follow";
import { projectWorkTrace } from "../src/lib/work-trace";
import { TranscriptList } from "../src/components/TranscriptList";
import type { CairnMessage } from "../src/api/types";

test("createTranscriptScroller unifies reply-top anchoring, bottom-follow timers, and jumpToLatest", async () => {
  const ctrl = createTranscriptScrollState("bottom");
  let far = false;
  let scrollEnds = 0;
  let canceled = 0;
  const scroller = createTranscriptScroller({
    ctrl,
    farFromLatest: { set: (v) => { far = v; } },
    getScrollRef: () => ({
      scrollToEnd: () => { scrollEnds += 1; },
      scrollTo: () => {},
      measure: async () => ({ pagePosition: { x: 0, y: 0 }, bounds: { origin: { x: 0, y: 0 }, size: { width: 400, height: 600 } } }),
    }) as never,
    getReplyView: () => undefined,
    scrollMeta: () => ({ hasEarlier: false, earlierLoading: false, earlierError: false, running: false }),
    onCancelFollow: () => { canceled += 1; },
  });

  scroller.syncReplyFollow({ latestReplyKey: null, hasItems: true, delayMs: 10, settleMs: 40 });
  await new Promise((r) => setTimeout(r, 25));
  expect(scrollEnds).toBe(1);

  scroller.syncReplyFollow({ latestReplyKey: null, hasItems: true, delayMs: 30, settleMs: 40 });
  scroller.cancelFollow();
  await new Promise((r) => setTimeout(r, 45));
  expect(scrollEnds).toBe(1);
  expect(canceled).toBe(1);

  far = true;
  scroller.jumpToLatest();
  expect(far).toBe(false);
  expect(scrollEnds).toBe(2);
  scroller.dispose();
});

test("projectWorkTrace normalizes placed, oar, and message work trace sources through one adapter", () => {
  const step = { key: "s1", kind: "tool" as const, title: "Read", detail: "a.ts", icon: "file" as const, status: "done" as const, underway: false };
  const placed = projectWorkTrace({
    kind: "placed",
    work: { key: "w1", steps: [step], durationMs: 1200, state: "stopped" },
  });
  expect(placed).toEqual({ steps: [step], durationMs: 1200, state: "stopped" });

  const oar = projectWorkTrace({
    kind: "oar",
    item: { key: "o1", kind: "work", text: "", at: 0, steps: [step], durationMs: 900, state: "active" },
  });
  expect(oar).toEqual({ steps: [step], durationMs: 900, state: "active" });

  const msg: CairnMessage = {
    id: "m1",
    role: "assistant",
    content: [
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "README.md" } },
      { type: "tool_result", tool_use_id: "t1", content: "ok" },
    ] as unknown as string,
    createdAt: 1_700_000_000_000,
  };
  const fromMsg = projectWorkTrace({ kind: "message", msg, state: "stopped" });
  expect(fromMsg.steps.length).toBeGreaterThan(0);
  expect(fromMsg.state).toBe("stopped");
  expect(typeof TranscriptList).toBe("function");
});
