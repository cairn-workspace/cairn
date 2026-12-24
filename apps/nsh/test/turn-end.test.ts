import { expect, test } from "nsh/test";
import { createCutInWatch, createVoiceWatch, DONE_MS, endOfTurn, PAUSE_MS, turnWaitMs, UNFINISHED_MS } from "../src/lib/turn-end";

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
  expect(endOfTurn({ words: " ", unchangedMs: 60_000, quietMs: 60_000, level: 0 })).toBe(false);
  expect(endOfTurn({ words: "好了吗？", unchangedMs: 60_000, quietMs: 60_000, level: 0.8 })).toBe(false);
  expect(endOfTurn({ words: "好了吗？", unchangedMs: DONE_MS, quietMs: DONE_MS, level: 0.1 })).toBe(true);
});

test("a quiet voice still talking keeps the turn, however long the recognizer takes to catch up", () => {
  const quietFor = createVoiceWatch();
  const talking = [0.05, 0.05, 0.28, 0.12, 0.3, 0.08, 0.22, 0.3, 0.1, 0.06, 0.27, 0.31, 0.07, 0.25];
  let quietMs = 0;
  let at = 0;
  for (let round = 0; round < 4; round += 1)
    for (const level of talking) {
      at += 100;
      quietMs = quietFor(level, at);
      expect(endOfTurn({ words: "帮我把登录", unchangedMs: 5_000, quietMs, level })).toBe(false);
    }
  for (let i = 0; i < PAUSE_MS / 100; i += 1) quietMs = quietFor(0.05 + (i % 2) * 0.03, (at += 100));
  expect(quietMs).toBe(PAUSE_MS);
  expect(endOfTurn({ words: "帮我把登录页改一下", unchangedMs: 5_000, quietMs, level: 0.05 })).toBe(true);
});

test("the steady noise of a room is not a voice", () => {
  const quietFor = createVoiceWatch();
  let quietMs = 0;
  for (let i = 0; i < 40; i += 1) quietMs = quietFor(0.25 + (i % 3) * 0.02, i * 100);
  expect(quietMs).toBeGreaterThanOrEqual(PAUSE_MS);
});

const cutInAt = (levels: readonly number[], playingSince: number) => {
  const cutsIn = createCutInWatch(50);
  const at = levels.findIndex((level, i) => cutsIn(level, i * 50, playingSince));
  return at < 0 ? null : at * 50;
};
const quiet = (ms: number) => Array<number>(ms / 50).fill(0);

test("what leaks of the answer itself while the echo canceller settles, measured on a MacBook Air, never interrupts it", () => {
  expect(cutInAt([...quiet(100), 0.19, 0.19, 0.15, 0.15, 0.22, 0.22, ...quiet(700), 0.31, 0.31, 0.62, 0.62, 0.12, 0.12, ...quiet(700), 0.17, 0.17], 0)).toBeNull();
});

test("words spoken over the answer interrupt it within a second, gaps between syllables included", () => {
  const words = [0.3, 0.3, 0.45, 0.45, 0.1, 0.1, 0.5, 0.5, 0.31, 0.31, 0.05, 0.4, 0.4, 0.4];
  const at = cutInAt([...quiet(3000), ...words], 0);
  expect(at).not.toBeNull();
  expect(at! - 3000).toBeLessThan(1000);
});
