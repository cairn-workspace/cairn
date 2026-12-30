import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("N-1 drawer edge strip arbitrates at root stack depth 1 and yields to native pop on pushed child views", async () => {
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });

  await app.waitFor("phone-home");
  await app.waitFor("phone-drawer-edge-strip");

  const edge = app.layout("phone-drawer-edge-strip")!;
  expect(edge.x).toBeLessThanOrEqual(1);
  expect(edge.width).toBe(24);

  await app.press("phone-drawer-edge-strip");
  await app.waitFor("phone-drawer");
  expect(app.layout("phone-drawer-edge-strip")).toBeNull();
  await app.screenshot(`${SHOT_DIR}/01-root-edge-drawer-open.png`).catch(() => undefined);

  await app.press("phone-drawer-backdrop");
  await app.waitFor("phone-drawer-edge-strip");

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer-project-p3");
  await app.press("phone-drawer-project-p3");
  await app.waitFor("conversation-pane");
  expect(app.layout("phone-drawer-edge-strip")).toBeNull();
  await app.screenshot(`${SHOT_DIR}/02-child-native-pop-unblocked.png`).catch(() => undefined);

  await app.press("phone-back");
  await app.waitFor("phone-home");
  await app.waitFor("phone-drawer-edge-strip");
});
