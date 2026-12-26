import { expect, test } from "nsh/test";
import { parseManualUnreadIds } from "../src/lib/manual-unread";

test("parseManualUnreadIds deduplicates valid non-empty string IDs", () => {
  expect(parseManualUnreadIds(null)).toEqual([]);
  expect(parseManualUnreadIds("bad")).toEqual([]);
  expect(parseManualUnreadIds(JSON.stringify(["t1", "", 42, "t2", "t1"]))).toEqual(["t1", "t2"]);
});
