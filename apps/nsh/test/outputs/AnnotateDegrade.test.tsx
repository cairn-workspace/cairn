import { expect, open, test } from "nsh/test";
import type { StubRequest, StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";

const TOKEN = "![report.html](attachment:t/page-1.html)";
const ok = (body: unknown): StubResponse => ({ status: 200, body });

test("annotated page renders browsing and active states cleanly", async () => {
  const app = await open("../annotate-entry.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      ...SIGNED_IN,
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view: { kind: "worker", todoId: "t-merge" } }),
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: (NETWORK["GET *api/bootstrap"] as StubResponse).body,
      }),
    },
    network: {
      ...NETWORK,
      "GET *api/oar/sessions/*/records*": ok({
        records: [
          {
            sessionId: "oar-t-merge",
            runEpoch: 1,
            oarSeq: 1,
            globalSeq: 1,
            at: "2026-12-25T09:00:00.000Z",
            kind: "assistant",
            payload: { text: `Done:\n\n${TOKEN}` },
          },
        ],
        summary: {},
        latestGlobalSeq: 1,
      }),
      "GET *api/attachments/*": (request: StubRequest) =>
        request.url.endsWith("/artifact")
          ? ok({ todoId: "t-merge", scopeKey: "t-merge", fileName: "report.html", kind: "page", versionId: "v1", versionSeq: 1, versionCount: 1 })
          : { status: 200, headers: { "content-type": "text/html" }, body: "<h1>Checkout</h1><p>Preview content stays browsable.</p>" },
      "GET *api/teams/*/artifact-notes": () => ok([]),
    },
  });
  await app.waitFor("page-block-page-1");
  await app.press("id:page-block-page-1 >> page-block-open");
  await app.waitFor("sandbox-webview");
  await app.waitFor("right-annotate-btn");
  await app.press("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-root"));
  await app.screenshot("dist/nsh-screenshots/01-annotate-browsing-light.png").catch(() => undefined);
  await app.keyboard.press("mod+alt+3");
  await app.waitFor("annotate-hint");
  expect(app.shows("annotate-hint")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/02-annotate-active-light.png").catch(() => undefined);
});
