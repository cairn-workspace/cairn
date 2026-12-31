import { expect, test } from "nsh/test";
import type { CairnMessage } from "../src/api/types";
import {
  collectReplyAttachmentMentions,
  collectReplyMediaPool,
  groupReplyParts,
  isAttachmentOnlyParts,
  splitMessageAttachments,
  splitReply,
} from "../src/lib/message-attachments";
import { coalesceChiefAttachmentMessages } from "../src/features/conversation/conversation-timeline";

const msg = (id: string, role: CairnMessage["role"], content: string, createdAt: number, extra: Partial<CairnMessage> = {}): CairnMessage => ({
  id,
  role,
  content,
  createdAt,
  ...extra,
});

test("groupReplyParts coalesces consecutive images and non-page files while preserving narrative order and onlyPage", () => {
  const text = [
    "第一段",
    "![a.png](attachment:t/a.png)",
    "![b.png](attachment:t/b.png)",
    "![c.pdf](attachment:t/c.pdf)",
    "第二段",
    "![d.png](attachment:t/d.png)",
    "![report.html](attachment:t/r.html)",
  ].join("\n\n");
  const parts = splitReply(text);
  const grouped = groupReplyParts(parts, "r");
  expect(grouped.map((g) => (g.kind === "attachments" ? `attachments:${g.items.length}` : g.kind))).toEqual([
    "text",
    "attachments:3",
    "text",
    "attachments:1",
    "page",
  ]);
  expect(grouped[1]?.kind === "attachments" ? grouped[1].items.map((i) => i.attachmentId) : []).toEqual(["a", "b", "c"]);
});

test("splitReply parses list-prefixed images, same-line multiple images, and file:// local images while preserving fenced code blocks", () => {
  const text = [
    "```md",
    "![code-example.png](attachment:t/not-an-attachment.png)",
    "```",
    "- ![list-shot.png](attachment:t/l1.png)",
    "![row1.png](attachment:t/r1.png) ![row2.webp](attachment:t/r2.webp)",
    "![local-svg](/tmp/demo.svg)",
    "![local-file](file:///tmp/my%20shot.png)",
    "反引号里的 `![inline-code.png](attachment:t/code.png)` 不该拆出。",
  ].join("\n");

  const parts = splitReply(text);
  const attachments = parts.filter((p) => p.kind === "image" || p.kind === "file");
  expect(attachments.map((p) => `${p.kind}:${p.attachmentId}`)).toEqual([
    "image:l1",
    "image:r1",
    "image:r2",
    "image:local:/tmp/demo.svg",
    "image:local:/tmp/my shot.png",
  ]);
  const textJoined = parts
    .filter((p) => p.kind === "text")
    .map((p) => p.text)
    .join("\n");
  expect(textJoined).toContain("![code-example.png](attachment:t/not-an-attachment.png)");
  expect(textJoined).toContain("`![inline-code.png](attachment:t/code.png)`");
});

test("splitMessageAttachments extracts multiple attachment tokens on the same line while skipping inline code", () => {
  const res = splitMessageAttachments("看看 ![a.png](attachment:t/a.png) ![b.png](attachment:t/b.png) 和 `![c.png](attachment:t/c.png)`");
  expect(res.attachments.map((a) => a.attachmentId)).toEqual(["a", "b"]);
  expect(res.text).toContain("`![c.png](attachment:t/c.png)`");
});

test("isAttachmentOnlyParts returns true only when every part is an image or file", () => {
  expect(isAttachmentOnlyParts(splitReply("![a.png](attachment:t/a.png)\n![b.png](attachment:t/b.png)"))).toBe(true);
  expect(isAttachmentOnlyParts(splitReply("说明：\n\n![a.png](attachment:t/a.png)"))).toBe(false);
  expect(isAttachmentOnlyParts([])).toBe(false);
});

test("collectReplyMediaPool merges reply attachments, inline image chips, and UI images in order without duplicates", () => {
  const raw = [
    "参考 [inline1.png](attachment:t/i1.png) 与 [doc.pdf](attachment:t/d1.pdf) 与 [inline2.jpg](attachment:t/i2.jpg)。",
    "![part1.png](attachment:t/p1.png)",
    "![part1-dup.png](attachment:t/p1.png)",
    "![clip.mp4](attachment:t/v1.mp4)",
  ].join("\n\n");
  const parts = splitReply(raw);
  const mentions = collectReplyAttachmentMentions(parts, raw);
  expect(mentions.map((m) => m.attachmentId)).toEqual(["i1", "d1", "i2", "p1", "v1"]);
  const pool = collectReplyMediaPool(parts, raw, [
    { kind: "image", key: "ui-1", attachmentId: "ui1", label: "ui1.png", mime: "image/png" },
  ]);
  expect(pool.map((p) => p.attachmentId)).toEqual(["i1", "i2", "p1", "v1", "ui1"]);
});

test("coalesceChiefAttachmentMessages merges adjacent pure-attachment assistant messages respecting boundaries and time gaps", () => {
  const base = 1_766_500_000_000;
  const list = [
    msg("w1", "assistant", "![w1.png](attachment:t/w1.png)", base),
    msg("w2", "assistant", "![w2.png](attachment:t/w2.png)", base + 1_000),
    msg("w3", "assistant", "![w3.png](attachment:t/w3.png)", base + 2_000),
    msg("a-txt", "assistant", "上面是三张交付截图。", base + 3_000),
    msg("b1", "assistant", "![b1.png](attachment:t/b1.png)", base + 4_000),
    msg("b2", "assistant", "![b2.png](attachment:t/b2.png)", base + 10 * 60_000),
    msg("c1", "assistant", "![c1.png](attachment:t/c1.png)", base + 10 * 60_000 + 1_000),
    msg("c2", "assistant", "![c2.png](attachment:t/c2.png)", base + 10 * 60_000 + 2_000),
    msg("d1", "assistant", "![d1.png](attachment:t/d1.png)", base + 10 * 60_000 + 3_000),
    msg("e1", "assistant", "![e1.png](attachment:t/e1.png)", base + 10 * 60_000 + 4_000, {
      tokenUsage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 },
    }),
  ];
  const coalesced = coalesceChiefAttachmentMessages(list, {
    hasWorkTrace: () => false,
    isCardOrNotice: () => false,
    hasBoundaryBefore: (id) => id === "c2",
    hasBoundaryAfter: (id) => id === "d1",
  });
  expect(coalesced.map((c) => c.memberIds)).toEqual([
    ["w1", "w2", "w3"],
    ["a-txt"],
    ["b1"],
    ["b2", "c1"],
    ["c2", "d1"],
    ["e1"],
  ]);
  expect(coalesced[0]!.anchorLastId).toBe("w3");
  expect(coalesced[0]!.text).toBe("![w1.png](attachment:t/w1.png)\n![w2.png](attachment:t/w2.png)\n![w3.png](attachment:t/w3.png)");
});
