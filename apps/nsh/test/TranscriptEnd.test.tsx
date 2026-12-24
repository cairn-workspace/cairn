import { expect, test } from "nsh/test";
import { pathTo } from "../feature-map/map";
import { visit } from "../feature-map/walk";
import { afterGrowth } from "../src/lib/transcript-follow";

const feature = (id: string) => pathTo(id).at(-1)!;

test("content that grows by itself keeps the end in view; what a press opens does not move the row pressed", () => {
  const pressed = { at: 1000, fromEnd: 400 };
  expect(afterGrowth(pressed, 9000)).toBe("jump");
  expect(afterGrowth(pressed, 1200)).toBe("stay");
  expect(afterGrowth({ at: 1000, fromEnd: 40 }, 1200)).toBe("glide");
});

test("opening the last row of a conversation brings what it holds into view", async () => {
  const app = await visit(feature("quota-exhausted"));
  await app.wait(900);
  const recap = app.layout("recap-consumer-chief-main")!;
  expect(recap.y + recap.height < app.layout("composer-input")!.y).toBe(true);
});

test("opening a row higher up leaves it where it was pressed", async () => {
  const app = await visit(feature("task"));
  await app.wait(900);
  const before = app.layout("trace-group")!.y;
  await app.press("trace-group");
  await app.wait(900);
  expect(Math.abs(app.layout("trace-group")!.y - before) < 2).toBe(true);
});
