import { expect, test } from "nsh/test";
import { compactAccountPlan, executionAccountParts } from "../src/lib/accounts";

test("compactAccountPlan strips leading Google prefix before AI plans only", () => {
  expect(compactAccountPlan("Google AI Pro")).toBe("AI Pro");
  expect(compactAccountPlan("Google AI Ultra")).toBe("AI Ultra");
  expect(compactAccountPlan("Google AI Starter")).toBe("AI Starter");
  expect(compactAccountPlan("  google ai pro  ")).toBe("ai pro");
  expect(compactAccountPlan("Pro")).toBe("Pro");
  expect(compactAccountPlan("Ultra")).toBe("Ultra");
  expect(compactAccountPlan("Max")).toBe("Max");
  expect(compactAccountPlan("Google One")).toBe("Google One");
  expect(compactAccountPlan("")).toBeNull();
  expect(compactAccountPlan("   ")).toBeNull();
  expect(compactAccountPlan(null)).toBeNull();
  expect(compactAccountPlan(undefined)).toBeNull();
});

test("executionAccountParts returns null when execution has no account metadata", () => {
  expect(executionAccountParts(null)).toBeNull();
  expect(executionAccountParts(undefined)).toBeNull();
  expect(executionAccountParts({ runtime: "antigravity", modelId: "gemini-4-neon" })).toBeNull();
});

test("executionAccountParts separates custom label and compact plan", () => {
  expect(
    executionAccountParts({
      provider: "antigravity",
      accountId: "acct-ultra",
      accountLabel: "Work",
      accountIdentity: "alice@example.com",
      accountPlan: "Google AI Ultra",
    }),
  ).toEqual({ label: "Work", plan: "AI Ultra" });
});

test("executionAccountParts prefers identity over default vendor label and compacts plan", () => {
  expect(
    executionAccountParts({
      provider: "antigravity",
      accountId: "acct-pro",
      accountLabel: "Antigravity",
      accountIdentity: "bob@example.com",
      accountPlan: "Google AI Pro",
    }),
  ).toEqual({ label: "bob@example.com", plan: "AI Pro" });
});

test("executionAccountParts avoids duplicating plan when label already includes it", () => {
  expect(
    executionAccountParts({
      provider: "antigravity",
      accountId: "acct-pro",
      accountLabel: "Work AI Pro",
      accountPlan: "Google AI Pro",
    }),
  ).toEqual({ label: "Work AI Pro", plan: null });
  expect(
    executionAccountParts({
      provider: "antigravity",
      accountId: "acct-pro",
      accountLabel: "Work Pro",
      accountPlan: "Pro",
    }),
  ).toEqual({ label: "Work Pro", plan: null });
});

test("executionAccountParts handles accountId-only and plan-only fallbacks", () => {
  expect(executionAccountParts({ accountId: "acct-deleted" })).toEqual({
    label: "acct-deleted",
    plan: null,
  });
  expect(executionAccountParts({ accountPlan: "Google AI Ultra" })).toEqual({
    label: null,
    plan: "AI Ultra",
  });
});
