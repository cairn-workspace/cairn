import { expect, test } from "nsh/test";
import { diagramDocument, drawDiagram, fitDrawing } from "../src/lib/diagram";
import { newestLivePage, splitReply } from "../src/lib/message-attachments";
import { livePageHeight, measuredPageHeight } from "../src/lib/output-preview";

const page = (id: string) => `![${id}.html](attachment:t/${id}.html)`;

test("only the newest reply with one page shows it live", () => {
  expect(newestLivePage([page("a"), "好", page("b"), "完"])).toBe("b");
  expect(newestLivePage([page("a"), `${page("b")}\n\n${page("c")}`])).toBe(null);
  expect(newestLivePage(["好"])).toBe(null);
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
  const colors = { background: "#fff", foreground: "#000", muted: "#666", surface: "#eee", border: "#999", danger: "#f00" };
  expect(diagramDocument({ svg: "<svg></svg>", width: 10, height: 10 }, colors).includes("default-src 'none'")).toBe(true);
});

test("a page's height is taken only from its own message and kept within bounds", () => {
  expect(measuredPageHeight(JSON.stringify({ type: "cairn:page-height", height: 240 }))).toBe(240);
  for (const bad of ["x", "null", JSON.stringify({ type: "other", height: 1 }), JSON.stringify({ type: "cairn:page-height", height: -4 })])
    expect(measuredPageHeight(bad)).toBe(null);
  expect([livePageHeight(10), livePageHeight(240), livePageHeight(9000)]).toEqual([80, 240, 560]);
});
