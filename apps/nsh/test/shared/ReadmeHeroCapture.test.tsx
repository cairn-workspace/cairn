import { expect, open, test } from "nsh/test";
import { SCENE_BEATS_MS } from "../../src/lib/scene-script";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const captureDir = () => process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

for (const scheme of ["light", "dark"] as const) {
  test(`English hero screenshot (${scheme}) shows zero Chinese`, async () => {
    const app = await open("../product-scene-en-entry.tsx", {
      platform: "macos",
      width: 1328,
      height: 868,
      colorScheme: scheme,
      storage: { [STORAGE_KEYS.APPEARANCE]: scheme },
      clock: {},
      network: {},
    });
    await app.waitFor("product-scene");
    await app.wait(SCENE_BEATS_MS.answered + 200);
    expect(app.shows("reply-stat")).toBe(true);
    expect(app.texts().filter((text) => /[\u4e00-\u9fff]/.test(text))).toEqual([]);
    await app.screenshot(`${captureDir()}/hero-en-${scheme}.png`).catch(() => undefined);
  });
}
