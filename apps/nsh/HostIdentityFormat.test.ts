import { expect, test } from "nsh/test";
import { formatAccountIdentity } from "./src/lib/format-account-identity";

test("formats raw long numeric ID cleanly without redundant prefix or vendor name", () => {
  expect(formatAccountIdentity("ID 1014187177031284")).toBe("1014…1284");
  expect(formatAccountIdentity("user@example.com")).toBe("user@example.com");
  expect(formatAccountIdentity("alice")).toBe("alice");
  expect(formatAccountIdentity(null)).toBeNull();
  expect(formatAccountIdentity("   ")).toBeNull();
});
