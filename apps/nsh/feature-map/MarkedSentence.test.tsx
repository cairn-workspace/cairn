import { expect, test } from "nsh/test";
import { open } from "../test/open-app";
import { splitReply } from "../src/lib/message-attachments";
import { readableReply } from "../src/lib/reply-ui/readable";
import { strokeBoxes, strokeShape } from "../src/lib/marker-stroke";
import { FEATURES } from "./map";
import { visit } from "./walk";

const line = (text: string, y: number, width: number) => ({ text, bounds: { origin: { x: 0, y }, size: { width, height: 23 } }, ascender: 0, descender: 0, capHeight: 0, xHeight: 0 });

test("a reply keeps its marked paragraph as a part of its own, and is copied without the tag", () => {
  const reply = "改好了。\n\n五项都列出。<mark>要不要收成一行？</mark>\n\n截图在成果里";
  expect(splitReply(reply).map((part) => part.kind === "text" && (part.marked ?? false))).toEqual([false, true, false]);
  expect(readableReply(reply)).toBe("改好了。\n\n五项都列出。要不要收成一行？\n\n截图在成果里");
});

test("the stroke starts and ends with the sentence, on each line it takes", () => {
  const all = [line("a", 0, 300), line("b", 23, 280), line("c", 46, 200)];
  const boxes = strokeBoxes(all, [line("a", 0, 120)], [all[0]!, all[1]!, line("c", 46, 90)]);
  expect(boxes.map((box) => [box.x, box.width])).toEqual([[120, 180], [0, 280], [0, 90]]);
  expect(strokeBoxes(all, [line("a", 0, 299)], [all[0]!, line("b", 23, 90)]).map((box) => [box.x, box.width])).toEqual([[0, 90]]);
  expect(strokeShape(200, 21, 1)).toEqual(strokeShape(200, 21, 1));
});


async function maybeShoot(app: Pick<Awaited<ReturnType<typeof visit>>, "screenshot">, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

const marked = FEATURES.find((feature) => feature.id === "marked-sentence")!;

test("the sentence is drawn over until the user answers", async () => {
  const app = await visit(marked, { network: { "POST */messages*": { status: 200, body: { ok: true } } } });
  expect(app.texts().join("")).toContain("要不要改成有问题的才展开，通过的收成一行？");
  expect(app.shows("marker")).toBe(true);
  await maybeShoot(app, "marked-sentence-active");
  await app.press("quick-reply-2");
  await app.waitFor("marker", { state: "gone" });
  expect(app.shows("marker-text")).toBe(true);
  await maybeShoot(app, "marked-sentence-faded");
});

test("an answer that could not be sent leaves the sentence marked", async () => {
  const app = await visit(marked, { network: { "POST */messages*": { status: 500, body: { error: "server error" } } } });
  await app.press("quick-reply-2");
  await app.waitFor("text:/发送失败/");
  await new Promise((done) => setTimeout(done, 400));
  expect(app.shows("marker")).toBe(true);
});

test("a marker that mounts hidden appears once on flips to true", async () => {
  const app = await open("../test/marker-flip-entry.tsx", { platform: "macos", width: 520, height: 240 });
  await app.waitFor("marker-text");
  expect(app.shows("marker")).toBe(false);
  await maybeShoot(app, "marker-flip-before");
  await app.press("flip-marker-on");
  await app.waitFor("marker");
  await new Promise((done) => setTimeout(done, 600));
  expect(app.shows("marker")).toBe(true);
  await maybeShoot(app, "marker-flip-after");
});

test("rapid marker toggles keep the marker mounted when flipped back on", async () => {
  const app = await open("../test/marker-flip-entry.tsx", { platform: "macos", width: 520, height: 240 });
  await app.waitFor("marker-text");
  await app.press("flip-marker-on");
  await app.waitFor("marker");
  await app.press("flip-marker-off");
  await new Promise((done) => setTimeout(done, 80));
  await app.press("flip-marker-on");
  await new Promise((done) => setTimeout(done, 450));
  expect(app.shows("marker")).toBe(true);
});
