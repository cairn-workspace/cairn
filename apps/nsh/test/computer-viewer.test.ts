import { parse } from "acorn";
import { expect, test } from "nsh/test";
import { buildComputerViewerHtml } from "../src/lib/computer-viewer-html";

test("the page that shows a computer is a script a browser can read", () => {
  for (const kind of ["browser", "desktop"] as const) {
    const page = buildComputerViewerHtml({ wsUrl: "wss://cairn.test/a", wsProtocols: [], acts: { wsUrl: "wss://cairn.test/b", wsProtocols: [] }, title: "</script>", kind, interactive: false });
    const script = page.slice(page.indexOf("<script>") + 8, page.lastIndexOf("</script>"));
    expect(parse(script, { ecmaVersion: 2023 }).body.length).toBeGreaterThan(5);
  }
});

test("rendered viewer html includes touch-action, coarse-pointer mobile key row, and touch-keys bar", () => {
  const page = buildComputerViewerHtml({
    wsUrl: "wss://cairn.test/a",
    wsProtocols: [],
    acts: null,
    title: "Studio Mac",
    kind: "desktop",
    interactive: true,
  });
  expect(page).toContain("touch-action: none");
  expect(page).toContain('id="touch-keys"');
  expect(page).toContain("pointer: coarse");
});

test("viewer ws.onclose surfaces close code and reason diagnostics on early disconnect", () => {
  const page = buildComputerViewerHtml({
    wsUrl: "ws://127.0.0.1:8787/api/computer-screen/abc",
    wsProtocols: ["binary"],
    acts: null,
    title: "MacBook",
    kind: "browser",
    interactive: false,
  });
  const script = page.slice(page.indexOf("<script>") + 8, page.lastIndexOf("</script>"));
  expect(parse(script, { ecmaVersion: 2023 }).body.length).toBeGreaterThan(5);
  expect(script).toContain("ws.onclose = (ev) =>");
  expect(script).toContain('tell({ type: "closed", code, reason, wasLive })');
  expect(script).toContain("window.cairnFailed(window.CAIRN_VIEWER_COPY.disconnected, detail)");
});

test("viewer html supports light mode palette, smooth canvas reveal, and Safari-style navigation bar", () => {
  const page = buildComputerViewerHtml({
    wsUrl: "wss://cairn.test/browser",
    wsProtocols: [],
    acts: null,
    title: "Mac",
    kind: "browser",
    interactive: false,
  });
  expect(page).toContain("@media (prefers-color-scheme: light)");
  expect(page).toContain("#f4f4f6");
  expect(page).toContain('id="nav-progress"');
  expect(page).toContain("window.cairnNavigating");
  expect(page).toContain('tell({ type: "frame", width, height })');
  expect(page).toContain("opacity: 0");
});
