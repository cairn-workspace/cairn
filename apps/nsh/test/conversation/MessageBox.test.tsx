import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";
import { richTimelineFixture } from "./rich-timeline-fixture";

const BOXES = [
  { name: "Coordinator", input: "composer-input", send: "composer-send-btn", talk: "composer-talk-btn", bar: "composer-bar" },
  {
    name: "worker",
    input: "task-thread-composer-input",
    send: "task-thread-send-btn",
    talk: "task-thread-talk-btn",
    bar: "task-thread-composer-bar",
  },
] as const;

test("the message box of the Coordinator and of a worker do the same, side by side", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: { ...richTimelineFixture.network },
  });
  await app.waitFor(`text:${richTimelineFixture.coordinatorMessages.at(-1)!.content}`);
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-composer-input");
  await app.wait(600);

  for (const box of BOXES) {
    const low = app.layout(box.bar)!.height;
    await app.type(box.input, `to ${box.name}`);
    await app.waitFor(box.send);
    await app.keyboard.press("shift+enter");
    await app.type(box.input, "and more");
    await app.waitUntil(() => app.layout(box.bar)!.height > low);
  }
  for (const box of BOXES) expect(app.value(box.input)).toBe(`to ${box.name}\nand more`);

  for (const box of BOXES) {
    await app.clear(box.input);
    await app.waitUntil(() => app.value(box.input) === "");
    await app.type(box.input, "/");
    await app.waitFor("composer-suggestions");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("composer-suggestions"));
    await app.clear(box.input);
  }
});
