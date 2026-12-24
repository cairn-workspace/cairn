import { expect, test } from "nsh/test";
import { stepThread, threadTranscript } from "../src/lib/thread-steps";

test("a copied conversation names who spoke and drops empty lines", () => {
  const text = threadTranscript([{ from: "owner", text: " 看看 " }, { from: "agent", text: "" }, { from: "agent", text: "**好**" }], "Cairn");
  expect(text).toBe("**我**\n\n看看\n\n---\n\n**Cairn**\n\n**好**");
  expect(threadTranscript([], "Cairn")).toBe("");
});

test("stepping stops at both ends and enters from outside at the near end", () => {
  const order = ["a", "b", "c"];
  expect(stepThread(order, 1, 1)).toBe("c");
  expect(stepThread(order, 2, 1)).toBe(null);
  expect(stepThread(order, 0, -1)).toBe(null);
  expect(stepThread(order, -1, 1)).toBe("a");
  expect(stepThread(order, -1, -1)).toBe("c");
  expect(stepThread([], -1, 1)).toBe(null);
});
