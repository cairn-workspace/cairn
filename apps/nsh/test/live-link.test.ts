import { expect, test } from "nsh/test";
import { createLiveLink, RECHECK_AFTER_MS } from "../src/lib/live-link";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("the first connection asks for nothing more", () => {
  let asked = 0;
  createLiveLink(() => asked++).status(true);
  expect(asked).toBe(0);
});

test("a lost connection is checked once, and what was missed is fetched when it is back", async () => {
  let asked = 0;
  const link = createLiveLink(() => asked++);
  link.status(true);
  link.status(false);
  link.status(false);
  expect(asked).toBe(0);
  await wait(RECHECK_AFTER_MS + 200);
  expect(asked).toBe(1);
  link.status(true);
  expect(asked).toBe(2);
});

test("a short blip fetches once and never asks while down", async () => {
  let asked = 0;
  const link = createLiveLink(() => asked++);
  link.status(true);
  link.status(false);
  link.status(true);
  expect(asked).toBe(1);
  await wait(RECHECK_AFTER_MS + 200);
  expect(asked).toBe(1);
});

test("signing out stops the check", async () => {
  let asked = 0;
  const link = createLiveLink(() => asked++);
  link.status(true);
  link.status(false);
  link.close();
  await wait(RECHECK_AFTER_MS + 200);
  expect(asked).toBe(0);
});
