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
