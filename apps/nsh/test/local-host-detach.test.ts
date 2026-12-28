import { expect, test } from "nsh/test";
import { detachThisComputer, stopThisComputer } from "../src/api/this-computer";

test("detachThisComputer is exported separately from stopThisComputer and resolves cleanly", async () => {
  expect(typeof detachThisComputer).toBe("function");
  expect(typeof stopThisComputer).toBe("function");
  expect(detachThisComputer).not.toBe(stopThisComputer);
  const result = await detachThisComputer();
  expect(result).toBe(undefined);
});
