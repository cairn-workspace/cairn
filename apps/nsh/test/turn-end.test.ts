import { expect, test } from "nsh/test";
import { DONE_MS, endOfTurn, PAUSE_MS, turnWaitMs, UNFINISHED_MS } from "../src/lib/turn-end";

test("a finished question or a plain answer goes at once", () => {
  for (const words of ["什么时候能好？", "这个能今天上线吗", "要不要先合并", "现在怎么样", "好的。", "可以", "先这样吧", "Is it done?", "yes"]) {
    expect([words, turnWaitMs(words)]).toEqual([words, DONE_MS]);
  }
});

test("a sentence that plainly goes on waits", () => {
  for (const words of ["帮我把登录页改一下，然后", "我觉得可以，但是。", "如果测试过了的话", "把首页和", "先看付款页，", "我想要那个嗯", "Fix the login page and", "I want to", "因为"]) {
    expect([words, turnWaitMs(words)]).toEqual([words, UNFINISHED_MS]);
  }
});

test("everything else waits for an ordinary pause", () => {
  for (const words of ["帮我把登录页改一下。", "改成红色的", "我在看付款页", "Fix the login page"]) {
    expect([words, turnWaitMs(words)]).toEqual([words, PAUSE_MS]);
  }
});

test("a turn never ends with nothing said or while a voice is still loud", () => {
  expect(endOfTurn({ words: " ", unchangedMs: 60_000, level: 0 })).toBe(false);
  expect(endOfTurn({ words: "好了吗？", unchangedMs: 60_000, level: 0.8 })).toBe(false);
  expect(endOfTurn({ words: "好了吗？", unchangedMs: DONE_MS, level: 0.1 })).toBe(true);
});
