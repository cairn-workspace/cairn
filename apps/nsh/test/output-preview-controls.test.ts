import { expect, test } from "nsh/test";
import type { DesignVersionRecord } from "../../../packages/shared/src/protocol/design";
import {
  buildPrintableHtml,
  computeMobilePreviewFrame,
  isHtmlPreviewTab,
  MOBILE_PREVIEW_WIDTH,
  nextPreviewModeOnCompare,
  pickDefaultCompareVersion,
  reconcileCompareVersionId,
  resolveExportHtmlFileName,
  resolveFollowPageAction,
  resolvePreviewBarDensity,
} from "../src/lib/output-preview-controls";

function ver(seq: number, source: DesignVersionRecord["source"] = "agent"): DesignVersionRecord {
  return {
    id: `v${seq}`,
    todoId: "t1",
    fileName: "report.html",
    seq,
    attachmentId: `a${seq}`,
    sizeBytes: 120,
    source,
    restoredFromSeq: null,
    createdAt: seq * 1000,
  };
}

test("computeMobilePreviewFrame uses 390px when wide and clamps cleanly in narrow split panes", () => {
  const wide = computeMobilePreviewFrame(900, 920);
  expect(wide.screenW).toBe(MOBILE_PREVIEW_WIDTH);
  expect(wide.screenH).toBe(844);
  expect(wide.narrow).toBe(false);
  expect(wide.outerW).toBe(MOBILE_PREVIEW_WIDTH + wide.bezel * 2);

  const narrow = computeMobilePreviewFrame(336, 700);
  expect(narrow.narrow).toBe(true);
  expect(narrow.screenW).toBe(288);
  expect(narrow.outerW).toBe(308);
  expect(narrow.outerW).toBeLessThanOrEqual(336);

  const withDock = computeMobilePreviewFrame(1000, 740, { bottomInset: 124 });
  expect(withDock.screenW).toBe(MOBILE_PREVIEW_WIDTH);
  expect(withDock.outerH).toBe(740 - 32 - 124);
});

test("isHtmlPreviewTab matches only non-markdown output-preview tabs", () => {
  const htmlTab = {
    id: "tab-1",
    kind: "output-preview" as const,
    title: "report.html",
    outputItem: { artifact: { id: "v1", attachmentId: "a1", fileName: "report.html", seq: 1 }, id: "v1", title: "report.html", subtitle: "report.html", html: "<h1>Hi</h1>" },
  };
  expect(isHtmlPreviewTab(htmlTab)).toBe(true);
  expect(isHtmlPreviewTab({ ...htmlTab, outputItem: { ...htmlTab.outputItem, markdown: "# Hi" } })).toBe(false);
  expect(isHtmlPreviewTab({ id: "tab-2", kind: "tasks", title: "Tasks" })).toBe(false);
  expect(isHtmlPreviewTab(null)).toBe(false);
});

test("pickDefaultCompareVersion and reconcileCompareVersionId pick previous version without self-compare", () => {
  const versions = [ver(3), ver(2), ver(1)];
  expect(pickDefaultCompareVersion([ver(1)], "v1")).toBe(null);
  expect(pickDefaultCompareVersion(versions, "v3")?.id).toBe("v2");
  expect(pickDefaultCompareVersion(versions, "v2")?.id).toBe("v1");
  expect(pickDefaultCompareVersion(versions, "v1")?.id).toBe("v3");

  expect(reconcileCompareVersionId(versions, "v3", "v1")).toBe("v1");
  expect(reconcileCompareVersionId(versions, "v2", "v2")).toBe("v1");
  expect(reconcileCompareVersionId(versions, "v3", "missing")).toBe("v2");
});

test("resolveFollowPageAction auto-advances only on latest and preserves old version views", () => {
  expect(resolveFollowPageAction({ viewingSeq: 2, latestKnownSeq: 2, incomingSeq: 2 })).toBe("ignore");
  expect(resolveFollowPageAction({ viewingSeq: 2, latestKnownSeq: 2, incomingSeq: 3 })).toBe("auto-advance");
  expect(resolveFollowPageAction({ viewingSeq: 1, latestKnownSeq: 2, incomingSeq: 3 })).toBe("notify-latest");
});

test("nextPreviewModeOnCompare forces desktop when comparing side-by-side", () => {
  expect(nextPreviewModeOnCompare(true, "mobile")).toBe("desktop");
  expect(nextPreviewModeOnCompare(false, "mobile")).toBe("mobile");
});

test("resolveExportHtmlFileName sanitizes invalid chars and preserves html extension", () => {
  expect(resolveExportHtmlFileName("report.html")).toBe("report.html");
  expect(resolveExportHtmlFileName("demo/page:v2")).toBe("demo_page_v2.html");
  expect(resolveExportHtmlFileName("  ")).toBe("preview.html");
});

test("buildPrintableHtml injects print script before closing body tag or at end", () => {
  const withBody = buildPrintableHtml("<html><body><h1>Hi</h1></body></html>");
  expect(withBody).toContain("print()");
  expect(withBody.indexOf("print()")).toBeLessThan(withBody.indexOf("</body>"));

  const fragment = buildPrintableHtml("<h1>Hi</h1>");
  expect(fragment).toContain("<h1>Hi</h1>");
  expect(fragment).toContain("print()");
});

test("resolvePreviewBarDensity maps container width to wide, compact, and tight modes", () => {
  expect(resolvePreviewBarDensity(0)).toBe("wide");
  expect(resolvePreviewBarDensity(Number.NaN)).toBe("wide");
  expect(resolvePreviewBarDensity(600)).toBe("wide");
  expect(resolvePreviewBarDensity(560)).toBe("wide");
  expect(resolvePreviewBarDensity(480)).toBe("compact");
  expect(resolvePreviewBarDensity(380)).toBe("compact");
  expect(resolvePreviewBarDensity(379)).toBe("tight");
  expect(resolvePreviewBarDensity(280)).toBe("tight");
});
