import { describe, expect, test } from "nsh/test";
import type { CairnMachine, MachineVendorAccounts } from "../src/api/types";
import { pruneAccountFromMap, pruneMachineAccountFromBootstrap } from "../src/lib/accounts";

function makeAccountsMap(
  activeAccountId: string | null,
  ids: string[],
): Record<string, MachineVendorAccounts | undefined> {
  return {
    antigravity: {
      activeAccountId,
      canSignIn: true,
      accounts: ids.map((id) => ({ id, label: id, state: "signed-in" })),
    },
    claude: {
      activeAccountId: "acct_claude_1",
      canSignIn: true,
      accounts: [{ id: "acct_claude_1", label: "claude@example.com", state: "signed-in" }],
    },
  };
}

describe("pruneAccountFromMap and pruneMachineAccountFromBootstrap", () => {
  test("removes a non-active account immediately while preserving activeAccountId and other vendors", () => {
    const accounts = makeAccountsMap("acct_primary", ["acct_primary", "acct_919bf4e9fd2d"]);
    const next = pruneAccountFromMap(accounts, "antigravity", "acct_919bf4e9fd2d");

    expect(next?.antigravity?.accounts.map((a) => a.id)).toEqual(["acct_primary"]);
    expect(next?.antigravity?.activeAccountId).toBe("acct_primary");
    expect(next?.claude?.accounts.map((a) => a.id)).toEqual(["acct_claude_1"]);
  });

  test("falls back activeAccountId to the first remaining account or null when removing the active account", () => {
    const withTwo = makeAccountsMap("acct_a", ["acct_a", "acct_b"]);
    const afterFirst = pruneAccountFromMap(withTwo, "antigravity", "acct_a");
    expect(afterFirst?.antigravity?.activeAccountId).toBe("acct_b");
    expect(afterFirst?.antigravity?.accounts.map((a) => a.id)).toEqual(["acct_b"]);

    const afterSecond = pruneAccountFromMap(afterFirst, "antigravity", "acct_b");
    expect(afterSecond?.antigravity?.activeAccountId).toBeNull();
    expect(afterSecond?.antigravity?.accounts).toEqual([]);
  });

  test("prunes only the target host inside bootstrapData without mutating other hosts", () => {
    const mac: CairnMachine = {
      id: "host_mac",
      name: "Mac",
      online: true,
      capabilities: { accounts: makeAccountsMap("acct_primary", ["acct_primary", "acct_919bf4e9fd2d"]) },
    };
    const mini: CairnMachine = {
      id: "host_mini",
      name: "Mini",
      online: true,
      capabilities: { accounts: makeAccountsMap("acct_919bf4e9fd2d", ["acct_919bf4e9fd2d"]) },
    };
    const boot = { machines: [mac, mini] };

    const next = pruneMachineAccountFromBootstrap(boot, "host_mac", "antigravity", "acct_919bf4e9fd2d");
    expect(next?.machines[0]?.capabilities?.accounts?.antigravity?.accounts.map((a) => a.id)).toEqual(["acct_primary"]);
    expect(next?.machines[1]?.capabilities?.accounts?.antigravity?.accounts.map((a) => a.id)).toEqual(["acct_919bf4e9fd2d"]);
    expect(boot.machines[0]?.capabilities?.accounts?.antigravity?.accounts.map((a) => a.id)).toEqual([
      "acct_primary",
      "acct_919bf4e9fd2d",
    ]);
  });

  test("returns original reference when accountId or vendor is absent", () => {
    const accounts = makeAccountsMap("acct_primary", ["acct_primary"]);
    expect(pruneAccountFromMap(accounts, "antigravity", "missing")).toBe(accounts);
    expect(pruneAccountFromMap(accounts, "codex", "acct_primary")).toBe(accounts);
    expect(pruneAccountFromMap(null, "antigravity", "acct_primary")).toBeNull();

    const boot = { machines: [{ id: "host_mac", name: "Mac", online: true, capabilities: { accounts } }] };
    expect(pruneMachineAccountFromBootstrap(boot, "host_other", "antigravity", "acct_primary")).toBe(boot);
    expect(pruneMachineAccountFromBootstrap(null, "host_mac", "antigravity", "acct_primary")).toBeNull();
  });
});
