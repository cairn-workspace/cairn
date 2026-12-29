import { expect, test } from "nsh/test";
import { streamingWithMarks } from "../../../packages/shared/src/protocol/reply-mark";
import { pagesNotIn, readReply } from "../src/lib/message-attachments";
import { stillScope, UiView } from "../src/lib/reply-ui/element";
import { extractInlineUiTags, hasInlineUiTag } from "../src/lib/reply-ui/inline";
import { readUiBlock, splitUi, type UiElement } from "../src/lib/reply-ui/parse";
import { readableReply } from "../src/lib/reply-ui/readable";
import { streamingWidgetHtml } from "../src/lib/widget";
import { groupOarRecords } from "../src/lib/work-trace";
import { resolveAttachmentMention } from "../src/ui/mention-icon";

test("streaming <mark> stays inside one text part and keeps inline highlight valid char by char", () => {
  const full = "已定位原因。\n\n核心问题是高度变化。<mark>要不要一起修？</mark>\n\n修完补录屏。";
  for (let i = 1; i <= full.length; i += 1) {
    const slice = full.slice(0, i);
    const reply = readReply(slice, { streaming: true });
    expect(reply.parts.length).toBe(1);
    expect(reply.parts[0]?.kind).toBe("text");
    if (reply.parts[0]?.kind === "text") {
      expect(reply.parts[0].marked ?? false).toBe(false);
    }
    const streamed = streamingWithMarks(slice);
    expect(streamed.endsWith("<m") || streamed.endsWith("<ma") || streamed.endsWith("<mar") || streamed.endsWith("<mark")).toBe(false);
  }
  expect(streamingWithMarks("前文 <mark>重点")).toBe("前文 <mark>重点</mark>");
  expect(streamingWithMarks("前文 <mark>")).toBe("前文 ");
  expect(streamingWithMarks("代码 `<mark>示例`")).toBe("代码 `<mark>示例`");
  // Settled reply still splits markedParagraph for MarkerText hand-drawn pen stroke.
  expect(readReply(full).parts.map((part) => part.kind === "text" && (part.marked ?? false))).toEqual([false, true, false]);
});

test("groupOarRecords marks only an active trailing assistant turn as streaming", () => {
  const base = { sessionId: "oar-1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1000 };
  const live = groupOarRecords([{ ...base, kind: "assistant", payload: { text: "正在输出" } }], true);
  expect(live[0]?.streaming).toBe(true);

  const settled = groupOarRecords(
    [
      { ...base, kind: "assistant", payload: { text: "已完成" } },
      { ...base, oarSeq: 2, globalSeq: 2, at: 2000, kind: "lifecycle", payload: { event: "turn_ended" } },
    ],
    true,
  );
  expect(settled[0]?.streaming).toBeUndefined();

  const inactive = groupOarRecords([{ ...base, kind: "assistant", payload: { text: "历史消息" } }], false);
  expect(inactive[0]?.streaming).toBeUndefined();
});

test("inline attachment mentions resolve safely and deduplicate only cited pages while preserving uncited PageCards", () => {
  expect(resolveAttachmentMention({ kind: "attachment", id: "att-1", label: "detail.html" })).toEqual({
    attachmentId: "att-1",
    key: "att-1",
    label: "detail.html",
    ext: "html",
  });
  expect(resolveAttachmentMention({ kind: "attachment", id: "team-a/oar-9.html", label: "报告" })).toEqual({
    attachmentId: "oar-9",
    key: "team-a/oar-9.html",
    label: "报告",
    ext: "html",
  });
  // Negative control: reject path traversal / invalid ids.
  expect(resolveAttachmentMention({ kind: "attachment", id: "../secret", label: "bad.html" })).toBeNull();

  const artifacts = [
    { fileName: "cited.html", attachmentId: "att-cited" },
    { fileName: "standalone.html", attachmentId: "att-standalone" },
  ];
  const left = pagesNotIn(artifacts, ["详情见 [cited.html](attachment:team/att-cited.html)。"]);
  expect(left.map((item) => item.attachmentId)).toEqual(["att-standalone"]);
});

test("inline ReplyUi tags extract cleanly without touching code spans or breaking prose lines", () => {
  const mixed = "结果 `<Badge>` 忽略，本次 <Badge tone=\"good\">11/11 通过</Badge> 可以合入。";
  expect(hasInlineUiTag("只有 `<Badge>` 代码")).toBe(false);
  expect(hasInlineUiTag(mixed)).toBe(true);

  const extracted = extractInlineUiTags(mixed, { streaming: true });
  expect(extracted.nodes.length).toBe(1);
  expect(extracted.markdown).toContain("`<Badge>`");
  expect(extracted.markdown).toContain(`[11/11 通过](${extracted.scheme}:0)`);
  expect(extracted.markdown).not.toContain('tone="good"');
  expect(readableReply(mixed)).toBe("结果 `<Badge>` 忽略，本次 11/11 通过 可以合入。");

  // Streaming partial tag never flashes raw source.
  const partial = extractInlineUiTags("正在验证 <Bad", { streaming: true });
  expect(partial.markdown).toBe("正在验证 ");
  expect(partial.nodes.length).toBe(0);

  // Line-start inline component followed by prose stays in text instead of splitting.
  const lineStart = "<Badge tone=\"good\">已通过</Badge> 可以直接合入。";
  expect(splitUi(lineStart)).toEqual([{ text: lineStart }]);

  // Inside Card, mixed text + <span> + <Badge> stay in ONE text item.
  const block = readUiBlock('<Card>共耗时 <span>1.2 秒</span>，<Badge tone="good">通过</Badge>！</Card>', 0).node as UiElement;
  const view = new UiView(block, stillScope([]));
  const items = view.items();
  expect(items.length).toBe(1);
  expect(items[0]?.kind).toBe("text");
  if (items[0]?.kind === "text") {
    expect(items[0].inlineUi?.nodes.length).toBe(1);
    expect(items[0].text).toContain("共耗时 1.2 秒，");
    expect(items[0].text).toContain("通过");
  }
});

test("streaming widget fences stay mounted inline and sanitize incomplete scripts/styles/tags", () => {
  const unclosedEmpty = readReply("对比：\n\n```widget 偏移\n", { streaming: true });
  expect(unclosedEmpty.parts.map((part) => part.kind)).toEqual(["text", "widget"]);
  expect(unclosedEmpty.waiting).toBe(true);

  const unclosedContent = readReply("对比：\n\n```widget 偏移\n<div class='row'>463 px</div>", { streaming: true });
  expect(unclosedContent.parts.map((part) => part.kind)).toEqual(["text", "widget"]);

  expect(streamingWidgetHtml("<style>body{color:red")).toBeNull();
  expect(streamingWidgetHtml("<script>alert(1)</script>")).toBeNull();
  expect(streamingWidgetHtml("<!-- half comment")).toBeNull();
  expect(streamingWidgetHtml("<style>.a{opacity:1}</style><p>已完成</p><script>bad(")).toBe(
    "<style>.a{opacity:1}</style><p>已完成</p>",
  );
  expect(streamingWidgetHtml("<div>463 px</div><span cl")).toBe("<div>463 px</div>");
  expect(streamingWidgetHtml("<scr<script></script>ipt>alert(1)</script>")).toBeNull();
  expect(streamingWidgetHtml("<style>.a{color:red}</style><style>.b{")).toBeNull();
  expect(streamingWidgetHtml("<style>.a{color:red}</style><p>ok</p><style>.b{")).toBe(
    "<style>.a{color:red}</style><p>ok</p>",
  );
  expect(streamingWidgetHtml("<sty<style></style>le>.a{color:red}</style>")).toBeNull();
  expect(streamingWidgetHtml("<!-- ok --><p>ok</p><!-- half")).toBe("<!-- ok --><p>ok</p>");
});
