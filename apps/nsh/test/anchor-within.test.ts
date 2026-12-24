import { expect, test } from "nsh/test";
import { anchorWithin } from "../src/lib/anchor-within";

const words = (x: number) => ({ origin: { x, y: 300 }, size: { width: 80, height: 20 } });
const edges = (x: number, area = { left: 264, width: 716 }) => {
  const { anchor, width } = anchorWithin(words(x), 400, area);
  return [anchor.origin.x - width / 2, anchor.origin.x + width / 2];
};

test("a box over selected words stays inside the conversation", () => {
  expect(edges(880)).toEqual([568, 968]);
  expect(edges(270)).toEqual([276, 676]);
  expect(edges(600)).toEqual([440, 840]);
  expect(edges(300, { left: 0, width: 360 })).toEqual([12, 348]);
});
