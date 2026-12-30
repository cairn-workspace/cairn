import { expect, test } from "nsh/test";
import { quantizeThumbnailWidth } from "../../src/features/conversation/MessageAttachments";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2d8AAAAASUVORK5CYII=",
  "base64",
);

test("A4: quantizeThumbnailWidth collapses sub-16px resize jitter to prevent WebView reload storms", () => {
  expect(quantizeThumbnailWidth(315)).toBe(320);
  expect(quantizeThumbnailWidth(319)).toBe(320);
  expect(quantizeThumbnailWidth(322)).toBe(320);
  expect(quantizeThumbnailWidth(327)).toBe(320);
  expect(quantizeThumbnailWidth(330)).toBe(336);
  expect(quantizeThumbnailWidth(8)).toBe(16);
  expect(quantizeThumbnailWidth(0)).toBe(16);
});

test("A2/A3: MediaViewer hides RightToolbar while open and switches items cleanly without backdrop re-fade", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "u-imgs",
              role: "user",
              content:
                "看这两张图\n\n![first.png](attachment:team-demo/att-img-1.png)\n![second.png](attachment:team-demo/att-img-2.png)",
              createdAt: 1,
            },
          ],
        },
      },
      "GET *api/attachments/att-img-1*": {
        status: 200,
        headers: { "content-type": "image/png" },
        body: ONE_PIXEL_PNG,
      },
      "GET *api/attachments/att-img-2*": {
        status: 200,
        headers: { "content-type": "image/png" },
        body: ONE_PIXEL_PNG,
      },
    },
  });

  await app.waitFor("right-toolbar");
  await app.waitFor("message-image-att-img-1");
  expect(app.shows("right-toolbar")).toBe(true);

  // Open first attachment -> MediaViewer opens and RightToolbar hides so top-right controls never overlap.
  await app.press("message-image-att-img-1");
  await app.waitFor("media-viewer");
  await app.waitFor("media-viewer-stage");
  expect(app.shows("right-toolbar")).toBe(false);
  expect(app.shows("media-viewer-close")).toBe(true);
  expect(app.shows("media-viewer-open")).toBe(true);
  expect(app.shows("1 / 2")).toBe(true);

  // Wait for initial backdrop fade to settle, then step right & left.
  await app.wait(200);
  await app.press("media-viewer-right");
  await app.waitFor("2 / 2");
  expect(app.shows("media-viewer")).toBe(true);
  expect(app.shows("right-toolbar")).toBe(false);

  await app.press("media-viewer-left");
  await app.waitFor("1 / 2");
  expect(app.shows("media-viewer")).toBe(true);
  expect(app.shows("right-toolbar")).toBe(false);

  // Close viewer -> RightToolbar returns.
  await app.press("media-viewer-close");
  await app.waitUntil(() => !app.shows("media-viewer"));
  await app.waitFor("right-toolbar");
  expect(app.shows("right-toolbar")).toBe(true);
});
