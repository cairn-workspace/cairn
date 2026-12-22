import { expect, test } from "nsh/test";
import { collectOutputs, replyTexts } from "../src/lib/outputs";

const file = (label: string, id: string) => `![${label}](attachment:t/${id}.${label.split(".").pop()})`;

test("outputs hold the pages, and every picture, video and file a reply handed over, newest first", () => {
  const page = { id: "v1", fileName: "report.html", attachmentId: "att-page", seq: 2 };
  const said = (id: string, role: string, content: string) => ({ id, role, content }) as never;
  const texts = replyTexts([said("1", "user", file("mine.pdf", "att-mine")), said("2", "assistant", `好了\n${file("old.pdf", "att-old")}`), said("3", "assistant", `${file("report.html", "att-page")}\n${file("shot.png", "att-shot")}\n${file("clip.mp4", "att-clip")}`)], []);
  expect(collectOutputs([page], texts).map((o) => [o.name, o.type])).toEqual([["report.html", "page"], ["shot.png", "image"], ["clip.mp4", "video"], ["old.pdf", "file"]]);
});

test("a worker's files count too, also those handed over between its steps", () => {
  const rec = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "w", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind, payload }) as never;
  const texts = replyTexts([], [
    rec(1, "user", { text: "做" }), rec(2, "assistant", { text: file("draft.png", "att-draft") }), rec(3, "tool", { callId: "a", stage: "ended", result: "ok", tool: "bash" }), rec(4, "assistant", { text: file("final.csv", "att-final") }),
  ]);
  expect(collectOutputs([], texts).map((o) => o.name)).toEqual(["final.csv", "draft.png"]);
});
