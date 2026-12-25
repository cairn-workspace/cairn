import { expect, test } from "nsh/test";
import { parseBtwCommand, parseSideChatCommand } from "../src/lib/btw-command";

test("parseSideChatCommand extracts side question after /side-chat and /btw prefixes", () => {
  expect(parseSideChatCommand("/side-chat Which file owns OAuth callback?")).toEqual({
    isSideChat: true,
    question: "Which file owns OAuth callback?",
  });
  expect(parseSideChatCommand("  /SIDE-CHAT  line 1\nline 2  ")).toEqual({
    isSideChat: true,
    question: "line 1\nline 2",
  });
  expect(parseSideChatCommand("/btw Which file owns OAuth callback?")).toEqual({
    isSideChat: true,
    question: "Which file owns OAuth callback?",
  });
  expect(parseBtwCommand("  /BTW  line 1\nline 2  ")).toEqual({
    isBtw: true,
    question: "line 1\nline 2",
  });
});

test("parseSideChatCommand handles bare /side-chat and /btw with empty question", () => {
  expect(parseSideChatCommand("/side-chat")).toEqual({ isSideChat: true, question: "" });
  expect(parseSideChatCommand("  /side-chat   ")).toEqual({ isSideChat: true, question: "" });
  expect(parseSideChatCommand("/btw")).toEqual({ isSideChat: true, question: "" });
  expect(parseBtwCommand("  /btw   ")).toEqual({ isBtw: true, question: "" });
});

test("parseSideChatCommand ignores normal messages and other slash commands", () => {
  expect(parseSideChatCommand("Hello there")).toEqual({ isSideChat: false, question: "" });
  expect(parseSideChatCommand("/model sonnet")).toEqual({ isSideChat: false, question: "" });
  expect(parseSideChatCommand("/side-chat2 something")).toEqual({ isSideChat: false, question: "" });
  expect(parseBtwCommand("/btw2 something")).toEqual({ isBtw: false, question: "" });
});
