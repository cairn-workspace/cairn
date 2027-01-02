import { expect, test } from "nsh/test";
import { BOOTSTRAP, NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const HOST = "https://cairn.test";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"><rect width="90" height="60" fill="#c8553d"/></svg>';

async function openOutputs(reply: string) {
  const bootstrap = BOOTSTRAP;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 1100,
    storage: {
      ...SIGNED_IN,
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: HOST, hostUrl: HOST, data: bootstrap }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: HOST, view: { kind: "worker", todoId: "t-merge" } }),
    },
    network: {
      ...NETWORK,
      "GET *api/todos/t-merge/design": { status: 200, body: { pages: [] } },
      "GET *api/attachments/*": { status: 200, headers: { "content-type": "image/svg+xml" }, body: SVG },
      "GET *api/oar/sessions/*/records*": {
        status: 200,
        body: {
          records: [{ sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: "2026-12-25T09:00:00.000Z", kind: "assistant", payload: { text: reply } }],
          summary: {},
          latestGlobalSeq: 1,
        },
      },
    },
  });
  await app.waitFor("composer-input");
  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("outputs-list");
  return app;
}

const picture = (name: string) => `![${name}.png](attachment:t/${name}.svg)`;
const file = (name: string) => `![${name}](attachment:t/${name})`;

test("outputs of several kinds stand in their own sections", async () => {
  const app = await openOutputs([picture("a"), picture("b"), picture("c"), file("quote.pdf"), file("data.csv")].join("\n\n"));
  await app.waitFor("outputs-section-image");
  await app.waitFor("outputs-section-file");
  expect(app.shows("outputs-section-video")).toBe(false);
  const at = (name: string) => app.layout(`artifact-${name}`)!;
  await app.waitFor("a.png");
  // The list is 312 wide here, which the nearest step of 16 rounds up to 320: wider than the panel.
  expect(app.layout("outputs-list")!.width).toBe(312);
  expect(at("b").y).toBe(at("a").y);
  expect(at("b").x).toBeGreaterThan(at("a").x);
  expect(at("c").y).toBeGreaterThan(at("a").y);
});

test("outputs of one kind need no heading", async () => {
  const app = await openOutputs([picture("a"), picture("b")].join("\n\n"));
  await app.waitFor("a.png");
  expect(app.shows("outputs-section-image")).toBe(false);
});
