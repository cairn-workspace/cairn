import { expect, test } from "nsh/test";
import { executionAccountBadge } from "../src/lib/accounts";

test("executionAccountBadge returns null when execution has no account metadata", () => {
  expect(executionAccountBadge(null)).toBeNull();
  expect(executionAccountBadge(undefined)).toBeNull();
  expect(executionAccountBadge({ runtime: "antigravity", modelId: "gemini-4-neon" })).toBeNull();
});

test("executionAccountBadge combines custom label and plan cleanly", () => {
  expect(
    executionAccountBadge({
      provider: "antigravity",
      accountId: "acct-ultra",
      accountLabel: "Work",
      accountIdentity: "alice@example.com",
      accountPlan: "Ultra",
    }),
  ).toBe("Work · Ultra");
});

test("executionAccountBadge prefers identity over default vendor label and appends plan", () => {
  expect(
    executionAccountBadge({
      provider: "claude",
      accountId: "acct-pro",
      accountLabel: "Claude",
      accountIdentity: "bob@example.com",
      accountPlan: "Pro",
    }),
  ).toBe("bob@example.com · Pro");
});

test("executionAccountBadge avoids duplicating plan when label already includes it", () => {
  expect(
    executionAccountBadge({
      provider: "antigravity",
      accountId: "acct-pro",
      accountLabel: "Work Pro",
      accountPlan: "Pro",
    }),
  ).toBe("Work Pro");
});

test("executionAccountBadge falls back cleanly to accountId or plan alone", () => {
  expect(executionAccountBadge({ accountId: "acct-deleted" })).toBe("acct-deleted");
  expect(executionAccountBadge({ accountPlan: "Ultra" })).toBe("Ultra");
});
