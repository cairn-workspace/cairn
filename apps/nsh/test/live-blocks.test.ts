import { expect, test } from "nsh/test";
import { diagramDocument, drawDiagram, fitDrawing } from "../src/lib/diagram";
import { DRAWN_DIAGRAM_TYPES } from "../../../packages/shared/src/records/reply-diagram";
import { drawnPagesOf, onlyPage, pagesNotIn, readReply, splitReply } from "../src/lib/message-attachments";
import { measuredPageHeight, outputPreviewDocument } from "../src/lib/output-preview";
import { widgetDocument } from "../src/lib/widget";
import { REPLY_UI_VS_HTML_PROMPT } from "../../../packages/shared/src/prompts/reply-ui";
import { UI_COMPONENTS } from "../src/lib/reply-ui/parse";

const page = (id: string) => `![${id}.html](attachment:t/${id}.html)`;

test("a reply with one page has a picture of it, the six newest are drawn", () => {
  expect(onlyPage(splitReply(`好\n\n${page("a")}`))).toBe("a");
  expect(onlyPage(splitReply(`${page("b")}\n\n${page("c")}`))).toBe(null);
  expect([...drawnPagesOf([page("a"), "好", `${page("b")}\n\n${page("c")}`, page("d")])]).toEqual(["a", "d"]);
  expect([...drawnPagesOf(["1", "2", "3", "4", "5", "6", "7"].map(page))]).toEqual(["2", "3", "4", "5", "6", "7"]);
});

test("a page is left for the end of the task only when no reply holds it", () => {
  const made = (id: string, fileName = `${id}.html`) => ({ fileName, attachmentId: id });
  expect(pagesNotIn([made("a"), made("b")], [page("a")]).map((left) => left.attachmentId)).toEqual(["b"]);
  expect(pagesNotIn([made("a2", "a.html")], [page("a")])).toEqual([]);
  expect(pagesNotIn([made("a")], ["好"])).toEqual([{ kind: "file", key: "a", attachmentId: "a", label: "a.html", ext: "html" }]);
});

test("a finished diagram block stands on its own, an unfinished or other block stays text", () => {
  const kinds = (text: string) => splitReply(text).map((part) => part.kind);
  expect(kinds("前\n\n```mermaid\nflowchart LR\nA-->B\n```\n\n后")).toEqual(["text", "diagram", "text"]);
  expect(kinds("```mermaid\nflowchart LR\nA-->B")).toEqual(["text"]);
  expect(kinds("```ts\nconst a = 1\n```")).toEqual(["text"]);
});

test("a diagram is drawn without a browser, what cannot be drawn is refused", () => {
  const drawing = drawDiagram("flowchart LR\n A[打开] --> B[完成]", 640)!;
  expect(drawing.svg.startsWith("<svg")).toBe(true);
  expect(drawDiagram("not a diagram", 640)).toBe(null);
  expect(drawDiagram("flowchart LR\n A[<script>alert(1)</script>] --> B", 640)?.svg.includes("<script") ?? false).toBe(false);
  expect(fitDrawing({ width: 800, height: 400 }, 400)).toEqual({ width: 400, height: 200 });
  expect(fitDrawing({ width: 300, height: 100 }, 400)).toEqual({ width: 300, height: 100 });
});

test("a diagram's page may not load or run anything", () => {
  const colors = { background: "#fff", foreground: "#000", muted: "#666", surface: "#eee", border: "#999", danger: "#f00", series: ["#123456"] };
  expect(diagramDocument({ svg: "<svg></svg>", width: 10, height: 10 }, colors).includes("default-src 'none'")).toBe(true);
});

test("a page's height is taken only from its own message", () => {
  expect(measuredPageHeight(JSON.stringify({ type: "cairn:page-height", height: 240 }))).toBe(240);
  for (const bad of ["x", "null", JSON.stringify({ type: "other", height: 1 }), JSON.stringify({ type: "cairn:page-height", height: -4 })])
    expect(measuredPageHeight(bad)).toBe(null);
});

const SOURCES: Record<string, string> = {
  flowchart: "flowchart LR\n A[打开] --> B[完成]",
  sequence: "sequenceDiagram\n 顾客->>网店: 下单",
  state: "stateDiagram-v2\n [*] --> 待付款",
  class: "classDiagram\n class 订单\n 订单 --> 商品",
  er: "erDiagram\n CUSTOMER ||--o{ ORDER : 下单",
  gantt: "gantt\n dateFormat YYYY-MM-DD\n section 设计\n 首页 :a1, 2026-12-01, 5d",
  pie: 'pie title 来源\n "搜索" : 46\n "邮件" : 9',
  mindmap: "mindmap\n  root((网店))\n    商品\n    订单",
  timeline: "timeline\n 2025 : 开店\n 2026 : 会员计划",
  xychart: 'xychart-beta\n x-axis ["一", "二"]\n bar [42, 55]',
  quadrantChart: "quadrantChart\n x-axis 省力 --> 费力\n 一键退款: [0.3, 0.8]",
  gitGraph: "gitGraph\n commit\n branch pay\n commit",
  journey: "journey\n section 付款\n 填地址: 2: 顾客",
};

test("every kind on the shared list is drawn, and others stay source", () => {
  expect(Object.keys(SOURCES).sort()).toEqual([...DRAWN_DIAGRAM_TYPES].sort());
  expect(Object.entries(SOURCES).filter(([, source]) => !drawDiagram(source, 640)).map(([kind]) => kind)).toEqual([]);
  expect(drawDiagram('packet-beta\n 0-15: "Port"', 640)).toBe(null);
});

test("a widget fence stands on its own with everything inside it, also while it is written", () => {
  const html = "<style>\np{margin:0}\n</style>\n<svg viewBox=\"0 0 1 1\"></svg>";
  const reply = readReply(`前\n\n\`\`\`widget 一天\n${html}\n\`\`\`\n\n后`);
  expect(reply.parts.map((part) => part.kind)).toEqual(["text", "widget", "text"]);
  expect(reply.parts[1]).toMatchObject({ title: "一天", html, closed: true });
  expect(reply.waiting).toBe(false);
  expect(readReply(`前\n\n\`\`\`widget 一天\n${html}`).waiting).toBe(true);
});

test("a widget wears the app's colours in both themes and asks for nothing outside", () => {
  const colors = { ground: "#101010", foreground: "#eeeeee", muted: "#999999", tile: "#222222", line: "#333333", accent: "#ffffff", accentForeground: "#000000", series: ["#8fb0d6"] };
  const page = widgetDocument("<p>1</p>", colors, true);
  for (const part of ["--scheme:dark", "--ground:#101010", "--c1:#8fb0d6", "prefers-reduced-motion"]) expect(page).toContain(part);
  expect(/https?:|@import|url\(/.test(page)).toBe(false);
  expect(outputPreviewDocument(page)).toContain("default-src 'none'");
});

const KIT_COLORS = { ground: "#ffffff", foreground: "#111111", muted: "#666666", tile: "#f5f5f5", line: "#e5e5e5", accent: "#111111", accentForeground: "#ffffff", series: ["#4f6d8f"] };

test("a widget without the kit looks as it did, one that uses it gets the parts and only the icons it names", () => {
  const plain = widgetDocument("<div class=\"tile title\">1</div>", KIT_COLORS, false);
  expect(plain.includes("k-title")).toBe(false);
  expect(plain.includes("window.Cairn")).toBe(false);
  const kit = widgetDocument("<div class=\"k-title\">1</div><svg class=\"k-icon\"><use href=\"#i-file\"/></svg><svg><use href=\"#i-nothing\"/></svg>", KIT_COLORS, false);
  expect(kit).toContain(".k-title{");
  expect(kit).toContain("window.Cairn");
  expect(kit.match(/<symbol /g)?.length).toBe(1);
  expect(/https?:|@import|url\(/.test(kit)).toBe(false);
});

test("every part and icon the model is told about exists", () => {
  const told = REPLY_UI_VS_HTML_PROMPT;
  const page = widgetDocument("<div class=\"k-title\">1</div>", KIT_COLORS, false);
  for (const [, part] of told.matchAll(/\b(k-[a-z]+)/g)) expect(page).toContain(part!);
  for (const [, call] of told.matchAll(/Cairn\.([a-z]+)\(/g)) expect(page).toContain(`\n${call}:function(`);
  for (const [, colour] of told.matchAll(/var\(--([a-z]+)\)/g)) expect(page).toContain(`--${colour}:`);
  const icons = told.match(/#i-file\\?"\/><\/svg>` with ([a-z -]+);/)![1]!.split(" ");
  expect(icons.length > 30).toBe(true);
  for (const icon of icons) expect(widgetDocument(`<i class="k-icon"></i>#i-${icon}`, KIT_COLORS, false)).toContain(`id="i-${icon}"`);
});

test("every ReplyUi component named in the prompt exists in UI_COMPONENTS and all real names are listed", () => {
  const told = REPLY_UI_VS_HTML_PROMPT;
  const known = new Set<string>(UI_COMPONENTS);
  expect(told).not.toContain("ValueSlider");
  expect(told).not.toContain("Canvas 2D");
  for (const name of UI_COMPONENTS) {
    expect(told).toContain(name);
  }
  const tagNames = [...told.matchAll(/<([A-Z][A-Za-z0-9]*)\b/g)].map((m) => m[1]!);
  expect(tagNames.length).toBeGreaterThan(0);
  for (const name of tagNames) {
    expect(known.has(name)).toBe(true);
  }
  const listMatch = told.match(/Components:\s*([^\n.]+)/);
  expect(listMatch).not.toBeNull();
  const listed = listMatch![1]!.split(/[\s,]+/).filter(Boolean);
  expect(listed.length).toBe(UI_COMPONENTS.length);
  for (const name of listed) {
    expect(known.has(name)).toBe(true);
  }
});
