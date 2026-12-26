import { expect, test } from "nsh/test";
import {
  canArbitrateDrawerEdgeGesture,
  decideDrawerEdgeGesture,
  DRAWER_EDGE_ZONE_PX,
  pickAttachmentViaNativeBridge,
  probeNativeBridgeCapabilities,
  shareViaNativeBridge,
} from "../src/mobile/phone-bridge";

test("N-1 enables drawer edge gesture strictly at root stack depth 1 when closed", () => {
  expect(canArbitrateDrawerEdgeGesture(1, false)).toBe(true);
  expect(canArbitrateDrawerEdgeGesture(1, true)).toBe(false);
  expect(canArbitrateDrawerEdgeGesture(2, false)).toBe(false);
  expect(canArbitrateDrawerEdgeGesture(3, true)).toBe(false);
});

test("N-1 arbitrates rightward edge swipe at depth 1 and yields to native pop at depth > 1", () => {
  expect(
    decideDrawerEdgeGesture({
      stackDepth: 1,
      drawerOpen: false,
      startX: DRAWER_EDGE_ZONE_PX - 4,
      deltaX: 64,
      deltaY: 6,
    }),
  ).toBe("open-drawer");

  expect(
    decideDrawerEdgeGesture({
      stackDepth: 2,
      drawerOpen: false,
      startX: 8,
      deltaX: 80,
      deltaY: 4,
    }),
  ).toBe("native-pop");

  expect(
    decideDrawerEdgeGesture({
      stackDepth: 1,
      drawerOpen: false,
      startX: DRAWER_EDGE_ZONE_PX + 20,
      deltaX: 80,
      deltaY: 4,
    }),
  ).toBe("ignore");

  expect(
    decideDrawerEdgeGesture({
      stackDepth: 1,
      drawerOpen: false,
      startX: 10,
      deltaX: 52,
      deltaY: 70,
    }),
  ).toBe("ignore");

  expect(
    decideDrawerEdgeGesture({
      stackDepth: 1,
      drawerOpen: true,
      startX: 300,
      deltaX: -64,
      deltaY: 8,
    }),
  ).toBe("close-drawer");
});

test("N-2 probes native bridge capabilities and degrades share and picker cleanly", async () => {
  const caps = probeNativeBridgeCapabilities({
    shareShow: async () => undefined,
    pickFiles: async () => [],
    pickImages: undefined,
  });
  expect(caps).toEqual({
    share: true,
    pickFiles: true,
    pickImages: false,
    camera: false,
  });

  const sharedPayloads: unknown[] = [];
  const copied: string[] = [];

  const nativeRes = await shareViaNativeBridge(
    { title: "Report", url: "https://example.com/r", files: ["/tmp/r.pdf"] },
    {
      shareShow: async (req) => {
        sharedPayloads.push(req);
      },
      writeClipboard: async (text) => {
        copied.push(text);
      },
    },
  );
  expect(nativeRes).toEqual({ via: "native-share", ok: true });
  expect(sharedPayloads).toEqual([{ title: "Report", files: ["/tmp/r.pdf"] }]);
  expect(copied).toEqual([]);

  const fallbackRes = await shareViaNativeBridge(
    { title: "Report", url: "https://example.com/r" },
    {
      shareShow: async () => {
        throw new Error("share sheet unavailable");
      },
      writeClipboard: async (text) => {
        copied.push(text);
      },
    },
  );
  expect(fallbackRes).toEqual({ via: "clipboard-fallback", ok: true });
  expect(copied).toEqual(["https://example.com/r"]);

  const fakeFile = { name: "photo.png" };
  const nativeImg = await pickAttachmentViaNativeBridge("images", {
    pickImages: async () => [{ file: fakeFile }],
    pickFiles: async () => [],
  });
  expect(nativeImg.via).toBe("native-images");
  expect(nativeImg.items).toHaveLength(1);

  const degradedCamera = await pickAttachmentViaNativeBridge("camera", {
    pickImages: undefined,
    pickFiles: async () => [{ name: "doc.pdf", status: "ok", file: { name: "doc.pdf" } }],
  });
  expect(degradedCamera.via).toBe("fallback-files");
  expect(degradedCamera.items).toHaveLength(1);

  const unavailable = await pickAttachmentViaNativeBridge("files", {
    pickFiles: undefined,
    pickImages: undefined,
  });
  expect(unavailable).toEqual({ via: "unavailable", items: [] });
});
