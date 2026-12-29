import { expect, test } from "nsh/test";
import { formatAccountIdentity } from "../../src/lib/format-account-identity";

test("hides raw long numeric ID so UI falls back to clean logged-in label", () => {
  expect(formatAccountIdentity("ID 1014187177031284")).toBeNull();
  expect(formatAccountIdentity("user@example.com")).toBe("user@example.com");
  expect(formatAccountIdentity("alice")).toBe("alice");
  expect(formatAccountIdentity(null)).toBeNull();
  expect(formatAccountIdentity("   ")).toBeNull();
});
