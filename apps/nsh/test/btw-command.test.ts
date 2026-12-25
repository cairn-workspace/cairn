import { expect, test } from "nsh/test";
import { parseBtwCommand } from "../src/lib/btw-command";

test("parseBtwCommand extracts side question after /btw prefix", () => {
  expect(parseBtwCommand("/btw Which file owns OAuth callback?")).toEqual({
    isBtw: true,
    question: "Which file owns OAuth callback?",
  });
  expect(parseBtwCommand("  /BTW  line 1\nline 2  ")).toEqual({
    isBtw: true,
    question: "line 1\nline 2",
  });
});

test("parseBtwCommand handles bare /btw with empty question", () => {
  expect(parseBtwCommand("/btw")).toEqual({ isBtw: true, question: "" });
  expect(parseBtwCommand("  /btw   ")).toEqual({ isBtw: true, question: "" });
});

test("parseBtwCommand ignores normal messages and other slash commands", () => {
  expect(parseBtwCommand("Hello there")).toEqual({ isBtw: false, question: "" });
  expect(parseBtwCommand("/model sonnet")).toEqual({ isBtw: false, question: "" });
  expect(parseBtwCommand("/btw2 something")).toEqual({ isBtw: false, question: "" });
});
