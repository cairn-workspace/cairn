import { expect, test } from "nsh/test";
import {
  OUTPUT_PREVIEW_BRIDGE,
  outputPreviewDocument,
  outputPreviewLinkFromMessage,
  STAGE_POINTER_TYPE,
  STAGE_SCROLL_TYPE,
  stagePointerDownFromMessage,
  stageScrollFromMessage,
} from "../src/lib/output-preview";

test("the output preview document refuses every network load and keeps the page's own content", () => {
  const doc = outputPreviewDocument("<!doctype html><html><body><img src=\"https://tracker.example/p.gif\"><a href=\"https://example.com\" target=\"_blank\">x</a></body></html>");
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(doc)?.[1] ?? "";
  expect(csp.includes("default-src 'none'")).toBe(true);
  expect(csp.includes("img-src data: blob:")).toBe(true);
  expect(doc.indexOf("Content-Security-Policy") < doc.indexOf("tracker.example")).toBe(true);
  expect(doc.includes("od:preview-open-link")).toBe(true);
});

test("links the page asks to open leave the preview only as safe browser URLs", () => {
  const msg = (url: unknown) => JSON.stringify({ type: "od:preview-open-link", url });
  expect(outputPreviewLinkFromMessage(msg("https://example.com/docs"))).toBe("https://example.com/docs");
  expect(outputPreviewLinkFromMessage(msg("mailto:team@example.com"))).toBe("mailto:team@example.com");
  expect(outputPreviewLinkFromMessage(msg("javascript:alert(1)"))).toBe(null);
  expect(outputPreviewLinkFromMessage(msg("file:///etc/passwd"))).toBe(null);
  expect(outputPreviewLinkFromMessage(JSON.stringify({ type: "other", url: "https://example.com" }))).toBe(null);
  expect(outputPreviewLinkFromMessage("not json")).toBe(null);
  expect(OUTPUT_PREVIEW_BRIDGE.includes("window.open")).toBe(true);
});

test("stage scroll and pointer messages are parsed strictly and injected into preview bridge", () => {
  expect(OUTPUT_PREVIEW_BRIDGE.includes(STAGE_SCROLL_TYPE)).toBe(true);
  expect(OUTPUT_PREVIEW_BRIDGE.includes(STAGE_POINTER_TYPE)).toBe(true);
  expect(stageScrollFromMessage(JSON.stringify({ type: STAGE_SCROLL_TYPE, deltaY: 28, scrollY: 140, atBottom: false }))).toEqual({
    deltaY: 28,
    scrollY: 140,
    atBottom: false,
  });
  expect(stageScrollFromMessage(JSON.stringify({ type: STAGE_SCROLL_TYPE, deltaY: Number.NaN, scrollY: 0, atBottom: false }))).toBe(null);
  expect(stageScrollFromMessage(JSON.stringify({ type: "other", deltaY: 10, scrollY: 10, atBottom: false }))).toBe(null);
  expect(stageScrollFromMessage(JSON.stringify({ type: STAGE_SCROLL_TYPE, deltaY: 10, scrollY: -1, atBottom: "yes" }))).toBe(null);
  expect(stageScrollFromMessage("not json")).toBe(null);
  expect(stagePointerDownFromMessage(JSON.stringify({ type: STAGE_POINTER_TYPE }))).toBe(true);
  expect(stagePointerDownFromMessage(JSON.stringify({ type: "other" }))).toBe(false);
  expect(stagePointerDownFromMessage("not json")).toBe(false);
});
