import { expect, test } from "nsh/test";
import { open } from "../open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported")
    ) {
      throw err;
    }
  }
}

test("renders FileDropOverlay scrim on macOS dark mode", async () => {
  const app = await open("../file-drop-overlay-fixture.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
  });
  await app.waitFor("file-drop-overlay");
  await app.waitFor("file-drop-scrim");
  await new Promise((r) => setTimeout(r, 300));
  await maybeShoot(app, "file-drop-overlay-after-dark");
});

test("renders FileDropOverlay scrim on macOS light mode", async () => {
  const app = await open("../file-drop-overlay-fixture.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
  });
  await app.waitFor("file-drop-overlay");
  await app.waitFor("file-drop-scrim");
  await new Promise((r) => setTimeout(r, 300));
  await maybeShoot(app, "file-drop-overlay-after-light");
});
