import { expect, test } from "nsh/test";
import type { CairnArtifact } from "../src/api/types";
import { anchorTaskArtifacts } from "../src/lib/task-artifact-anchors";
import type { TraceItem } from "../src/lib/work-trace";

const item = (
  kind: TraceItem["kind"],
  seq: number,
  at?: number,
  text = "",
): TraceItem => ({
  key: `oar-1-1-${seq}`,
  kind,
  text,
  ...(at !== undefined ? { at } : {}),
});

const art = (id: string, seq: number, createdAt?: number): CairnArtifact => ({
  id: `v-${id}`,
  fileName: `${id}.html`,
  attachmentId: id,
  seq,
  ...(createdAt !== undefined ? { createdAt } : {}),
});

test("anchors HTML artifact at its originating turn and freezes position when new turns stream below", () => {
  const turn1: TraceItem[] = [
    item("user", 1, 1000, "Build report 1"),
    item("work", 2, 1010),
    item("assistant", 3, 1200, "Report 1 ready."),
  ];
  const a1 = art("report-1", 2, 1050);

  const before = anchorTaskArtifacts(turn1, [a1], ["Report 1 ready."]);
  expect(before.unanchored).toEqual([]);
  expect(before.byItemKey.get("oar-1-1-3")?.map((f) => f.attachmentId)).toEqual(["report-1"]);

  const withTurn2: TraceItem[] = [
    ...turn1,
    item("user", 4, 2000, "Build report 2"),
    item("work", 5, 2010),
    item("assistant", 6, 2200, "Report 2 ready."),
  ];
  const a2 = art("report-2", 5, 2050);

  const after = anchorTaskArtifacts(withTurn2, [a1, a2], ["Report 1 ready.", "Report 2 ready."]);
  expect(after.byItemKey.get("oar-1-1-3")?.map((f) => f.attachmentId)).toEqual(["report-1"]);
  expect(after.byItemKey.get("oar-1-1-6")?.map((f) => f.attachmentId)).toEqual(["report-2"]);
});

test("orders multiple HTML artifacts in one turn by seq ascending without collapsing earlier entries", () => {
  const items: TraceItem[] = [
    item("user", 1, 1000),
    item("work", 2, 1010),
    item("assistant", 3, 1200, "Two artifacts ready."),
  ];
  const anchored = anchorTaskArtifacts(
    items,
    [art("second", 3, 1080), art("first", 2, 1040)],
    ["Two artifacts ready."],
  );
  expect(anchored.byItemKey.get("oar-1-1-3")?.map((f) => f.attachmentId)).toEqual([
    "first",
    "second",
  ]);
});

test("deduplicates HTML artifacts already embedded in assistant reply markdown", () => {
  const items: TraceItem[] = [
    item("work", 1, 1000),
    item("assistant", 2, 1100, "Done:\n\n![first.html](attachment:t/first.html)"),
  ];
  const anchored = anchorTaskArtifacts(
    items,
    [art("first", 1, 1020), art("second", 2, 1040)],
    ["Done:\n\n![first.html](attachment:t/first.html)"],
  );
  expect(anchored.byItemKey.get("oar-1-1-2")?.map((f) => f.attachmentId)).toEqual(["second"]);
});

test("anchors artifact emitted before any assistant reply onto its work block without dropping it", () => {
  const items: TraceItem[] = [
    item("user", 1, 1000),
    item("work", 2, 1010),
    item("error", 3, 1100, "Runner paused"),
  ];
  const anchored = anchorTaskArtifacts(items, [art("draft", 2, 1050)], []);
  expect(anchored.unanchored).toEqual([]);
  expect(anchored.byItemKey.get("oar-1-1-2")?.map((f) => f.attachmentId)).toEqual(["draft"]);
});

test("preserves anchored turn positions across loadEarlier pagination", () => {
  const recentOnly: TraceItem[] = [
    item("user", 4, 2000),
    item("work", 5, 2010),
    item("assistant", 6, 2200, "Second turn"),
  ];
  const a1 = art("earlier-page", 2, 1050);
  const a2 = art("later-page", 5, 2050);

  const beforeLoad = anchorTaskArtifacts(recentOnly, [a2], ["Second turn"]);
  expect(beforeLoad.byItemKey.get("oar-1-1-6")?.map((f) => f.attachmentId)).toEqual(["later-page"]);

  const withEarlier: TraceItem[] = [
    item("user", 1, 1000),
    item("work", 2, 1010),
    item("assistant", 3, 1200, "First turn"),
    ...recentOnly,
  ];
  const afterLoad = anchorTaskArtifacts(withEarlier, [a1, a2], ["First turn", "Second turn"]);
  expect(afterLoad.byItemKey.get("oar-1-1-3")?.map((f) => f.attachmentId)).toEqual(["earlier-page"]);
  expect(afterLoad.byItemKey.get("oar-1-1-6")?.map((f) => f.attachmentId)).toEqual(["later-page"]);
});

test("seeded randomized interleaving preserves frozen anchor keys for all prior artifacts", () => {
  let state = 7788;
  const nextRand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  for (let run = 0; run < 20; run += 1) {
    const items: TraceItem[] = [];
    const artifacts: CairnArtifact[] = [];
    const replies: string[] = [];
    const frozenAnchor = new Map<string, string>();
    let seq = 1;
    let time = 1000;
    for (let turn = 0; turn < 5; turn += 1) {
      items.push(item("user", seq++, time, `prompt ${turn}`));
      time += 100;
      const workSeq = seq++;
      items.push(item("work", workSeq, time));
      const artTime = time + 20;
      time += 100;
      const hasAssistant = nextRand() > 0.25;
      const assistantSeq = hasAssistant ? seq++ : null;
      if (assistantSeq !== null) {
        const reply = `reply ${turn}`;
        items.push(item("assistant", assistantSeq, time, reply));
        replies.push(reply);
      }
      if (nextRand() > 0.3) {
        const id = `r${run}-t${turn}`;
        artifacts.push(art(id, workSeq, artTime));
        frozenAnchor.set(id, `oar-1-1-${assistantSeq ?? workSeq}`);
      }
      time += 500;
      const anchored = anchorTaskArtifacts(items, artifacts, replies);
      for (const [id, expectedKey] of frozenAnchor) {
        const bucket = anchored.byItemKey.get(expectedKey) ?? [];
        expect(bucket.some((entry) => entry.attachmentId === id)).toBe(true);
      }
    }
  }
});

test("defers earlier-page HTML artifacts while hasEarlier is true and while recordsLoading is true", () => {
  const recentOnly: TraceItem[] = [
    item("user", 4, 2000, "Follow up"),
    item("work", 5, 2010),
    item("assistant", 6, 2200, "Second turn"),
  ];
  const a1 = art("earlier-1", 1, 1050);
  const a2 = art("earlier-2", 2, 1150);
  const a3 = art("later-1", 3, 2050);

  const whileLoading = anchorTaskArtifacts([], [a1, a2, a3], [], { recordsLoading: true });
  expect(whileLoading.byItemKey.size).toBe(0);
  expect(whileLoading.unanchored).toEqual([]);

  const initialTail = anchorTaskArtifacts(recentOnly, [a1, a2, a3], ["Second turn"], {
    hasEarlier: true,
    recordsLoading: false,
  });
  expect(initialTail.unanchored).toEqual([]);
  expect(initialTail.byItemKey.get("oar-1-1-6")?.map((f) => f.attachmentId)).toEqual(["later-1"]);

  const withEarlier: TraceItem[] = [
    item("user", 1, 1000, "Initial request"),
    item("work", 2, 1010),
    item("assistant", 3, 1200, "First turn"),
    ...recentOnly,
  ];
  const afterScrollUp = anchorTaskArtifacts(
    withEarlier,
    [a1, a2, a3],
    ["First turn", "Second turn"],
    { hasEarlier: false, recordsLoading: false },
  );
  expect(afterScrollUp.byItemKey.get("oar-1-1-3")?.map((f) => f.attachmentId)).toEqual([
    "earlier-1",
    "earlier-2",
  ]);
  expect(afterScrollUp.byItemKey.get("oar-1-1-6")?.map((f) => f.attachmentId)).toEqual(["later-1"]);
});
