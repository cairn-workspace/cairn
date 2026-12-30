import { expect, test } from "nsh/test";
import { bottomScrim, edgeProgress, footMask, MASK, SCRIM, SCRIM_INACTIVE, scrollEdgeMask, topFootMask, topMask, topScrim } from "../src/ui/scroll-edge";

test("text under the title fades along Raycast's three stops", () => {
  expect(topScrim("#ffffff", 100)).toBe("linear-gradient(to bottom, #ffffffff 0px, #ffffffe6 30px, #ffffff00 100px)");
  expect(topScrim("#ffffff", 400, SCRIM_INACTIVE)).toBe("linear-gradient(to bottom, #ffffffff 0px, #ffffffed 40px, #ffffff00 100px)");
});

test("the fade grows with the distance scrolled and is full after its own height", () => {
  expect([0, 50, 100, 900].map((y) => edgeProgress(y, SCRIM))).toEqual([0, 0.5, 1, 1]);
  expect(topScrim("#111113", 0)).toBe("none");
  expect(topScrim("#111113", 50)).toContain("#11111373 30px");
});

test("a list on a translucent sidebar is masked, so no colour is laid over the material", () => {
  expect(topMask(0)).toBe("linear-gradient(to bottom, #00000000 0px, #000000ff 0px, #000000ff 80px)");
  expect(topMask(MASK.height)).toBe("linear-gradient(to bottom, #00000000 0px, #00000026 40px, #000000ff 80px)");
});

test("text going under the message box fades from below the same way, and is clear at the end", () => {
  expect(bottomScrim("#ffffff", 0, 72)).toBe("none");
  expect(bottomScrim("#ffffff", 100, 72)).toBe("linear-gradient(to top, #ffffffff 0px, #ffffffbf 50px, #ffffff00 100px)");
});

test("popup and modal lists fade only the edges that have hidden content", () => {
  expect(scrollEdgeMask(0, 0, 220)).toBe("none");
  expect(scrollEdgeMask(0, 40, 220)).toBe("linear-gradient(to bottom, #000000ff 0px, #000000ff 200px, #00000000 220px)");
  expect(scrollEdgeMask(30, 40, 220)).toBe("linear-gradient(to bottom, #00000000 0px, #000000ff 20px, #000000ff 200px, #00000000 220px)");
  expect(scrollEdgeMask(30, 0, 220)).toBe("linear-gradient(to bottom, #00000000 0px, #000000ff 20px, #000000ff 220px)");
  expect(scrollEdgeMask(10, 12, 220, 24)).toBe("linear-gradient(to bottom, #00000000 0px, #000000ff 10px, #000000ff 208px, #00000000 220px)");
});

test("a list under floating buttons fades below them and not at its end", () => {
  expect(footMask(0, 50)).toBe("none");
  expect(footMask(200, 50)).toBe("linear-gradient(to top, #00000000 0px, #00000040 39px, #000000ff 78px)");
});

test("topFootMask composes 3-stop top and foot masks with zero fade at rest", () => {
  const sheetTop = { height: 68, middle: MASK.middle, through: MASK.through };
  expect(topFootMask(0, sheetTop, 0, 50, 500)).toBe("none");
  expect(topFootMask(0, sheetTop, 200, 50, 500)).toBe("linear-gradient(to top, #00000000 0px, #00000040 39px, #000000ff 78px)");
  expect(topFootMask(100, sheetTop, 0, 50, 500)).toBe("linear-gradient(to bottom, #00000000 0px, #00000026 34px, #000000ff 68px)");
  expect(topFootMask(100, sheetTop, 200, 50, 500)).toBe(
    "linear-gradient(to bottom, #00000000 0px, #00000026 34px, #000000ff 68px, #000000ff 422px, #00000040 461px, #00000000 500px)",
  );
});
