import { expect, test } from "nsh/test";
import { buildMakeItems, collectOutputs, dispatchOpenOutput, isExternalLinkArtifact, replyTexts, type Output } from "../src/lib/outputs";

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

test("dispatchOpenOutput routes todo apps, artifacts, non-artifact reply files, and attachments through one path", () => {
  const calls: string[] = [];
  const handlers = {
    openTaskApp: (id: string) => calls.push(`app:${id}`),
    openArtifact: (a: { id: string }) => calls.push(`artifact:${a.id}`),
    openReplyFile: (f: { attachmentId: string }) => calls.push(`file:${f.attachmentId}`),
    openAttachment: (item: { attachmentId: string }) => calls.push(`attachment:${item.attachmentId}`),
  };
  const appOut: Output = { key: "k1", type: "app", name: "app", attachmentId: "att-1", todoId: "todo-9" };
  const pageOut: Output = {
    key: "k2",
    type: "page",
    name: "p.html",
    attachmentId: "att-1",
    artifact: { id: "art-1", attachmentId: "att-1", fileName: "p.html", seq: 1 },
  };
  const fileOut: Output = {
    key: "k3",
    type: "file",
    name: "spec.pdf",
    attachmentId: "att-2",
    item: { kind: "file", key: "f1", attachmentId: "att-2", label: "spec.pdf", ext: "pdf" },
  };
  const imgOut: Output = {
    key: "k4",
    type: "image",
    name: "shot.png",
    attachmentId: "att-3",
    item: { kind: "image", key: "i1", attachmentId: "att-3", label: "shot.png", mime: "image/png" },
  };
  expect(dispatchOpenOutput(appOut, handlers)).toBe("task-app");
  expect(dispatchOpenOutput(pageOut, handlers)).toBe("artifact");
  expect(dispatchOpenOutput(fileOut, handlers)).toBe("reply-file");
  expect(dispatchOpenOutput(imgOut, handlers)).toBe("attachment");
  expect(calls).toEqual(["app:todo-9", "artifact:art-1", "file:att-2", "attachment:att-3"]);
});

test("external-link captured artifacts are flagged as public links in outputs metadata", () => {
  expect(isExternalLinkArtifact("external-link-a1b2c3d4e5.html")).toBe(true);
  expect(isExternalLinkArtifact("report.html")).toBe(false);
  const items = buildMakeItems([
    {
      key: "ext-1",
      type: "page",
      name: "external-link-a1b2c3d4e5.html",
      attachmentId: "att-ext-1",
      artifact: { id: "v-ext-1", attachmentId: "att-ext-1", fileName: "external-link-a1b2c3d4e5.html", seq: 1 },
    },
    {
      key: "page-1",
      type: "page",
      name: "report.html",
      attachmentId: "att-page-1",
      artifact: { id: "v-page-1", attachmentId: "att-page-1", fileName: "report.html", seq: 1 },
    },
  ]);
  expect(items[0]?.badge).not.toBe(items[1]?.badge);
  expect(items[0]?.meta).not.toBe(items[1]?.meta);
});
