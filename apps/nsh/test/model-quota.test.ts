import { expect, test } from "nsh/test";
import type { CairnMachine, MachineAccountEntry } from "../src/api/types";
import { accountRemainingSummary, eligibleSpareAccounts, modelQuotaBadgeText } from "../src/lib/model-quota";

const HOUR = 3_600_000;
const DAY = 86_400_000;

function makeAccount(id: string, extra: Partial<MachineAccountEntry> = {}): MachineAccountEntry {
  return {
    id,
    label: id,
    state: "signed-in",
    ...extra,
  };
}

test("eligibleSpareAccounts excludes limited, expired, and suspended accounts", () => {
    const now = Date.now();
    const accounts: MachineAccountEntry[] = [
      makeAccount("acct-healthy", {
        usage: {
          windows: [
            { id: "gemini-5h", name: "5h", usedPercent: 20, durationMs: 5 * HOUR, resetsAt: new Date(now + HOUR).toISOString() },
            { id: "gemini-weekly", name: "weekly", usedPercent: 35, durationMs: 7 * DAY, resetsAt: new Date(now + 2 * DAY).toISOString() },
          ],
        },
      }),
      makeAccount("acct-limited", { state: "limited" }),
      makeAccount("acct-suspended", { state: "suspended" }),
      makeAccount("acct-expired", { state: "expired" }),
    ];

    const spares = eligibleSpareAccounts(accounts, now);
    expect(spares.map((a) => a.id)).toEqual(["acct-healthy"]);
    expect(accountRemainingSummary(spares[0]!, now)).toContain("80%");
    expect(accountRemainingSummary(spares[0]!, now)).toContain("65%");
  });

  test("modelQuotaBadgeText formats 5h and weekly remaining percentages for matching model scope", () => {
    const now = Date.now();
    const machine: CairnMachine = {
      id: "m1",
      name: "Mac mini",
      kind: "local",
      online: true,
      capabilities: {
        accounts: {
          antigravity: {
            canSignIn: true,
            activeAccountId: "a1",
            accounts: [
              makeAccount("a1", {
                usage: {
                  windows: [
                    { id: "gemini-5h", name: "gemini-5h", usedPercent: 18, durationMs: 5 * HOUR, resetsAt: new Date(now + HOUR).toISOString() },
                    { id: "gemini-weekly", name: "gemini-weekly", usedPercent: 36, durationMs: 7 * DAY, resetsAt: new Date(now + 3 * DAY).toISOString() },
                    { id: "3p-weekly", name: "3p-weekly", usedPercent: 90, durationMs: 7 * DAY, resetsAt: new Date(now + 3 * DAY).toISOString() },
                  ],
                },
              }),
            ],
          },
        },
      },
    };

    const geminiQuota = modelQuotaBadgeText("antigravity", "gemini-pro-orchestrator-neon", [machine], null, now);
    expect(geminiQuota).toBe("5h 82% · 7d 64%");

    const claudeOnAgQuota = modelQuotaBadgeText("antigravity", "claude-sonnet-4-6", [machine], null, now);
    expect(claudeOnAgQuota).toBe("7d 10%");

  expect(modelQuotaBadgeText("unknown-provider", "foo", [machine], null, now)).toBeNull();
});

test("eligibleSpareAccounts shares server quota-group, pause, cooldown, and exhausted-window rules", () => {
  const now = Date.now();
  const accounts: MachineAccountEntry[] = [
    makeAccount("acct-paused", { paused: true }),
    makeAccount("acct-cooldown", { cooldownUntil: now + HOUR }),
    makeAccount("acct-gemini-held", {
      groupHolds: { gemini: { limitedUntil: now + HOUR } },
    }),
    makeAccount("acct-gemini-100pct", {
      usage: {
        updatedAt: now,
        windows: [{ id: "gemini-5h", usedPercent: 100, resetsAt: new Date(now + HOUR).toISOString() }],
      },
    }),
    makeAccount("acct-3p-only-limited", {
      state: "limited",
      groupHolds: { "3p": { limitedUntil: now + HOUR } },
      usage: {
        updatedAt: now,
        windows: [
          { id: "gemini-5h", usedPercent: 30, resetsAt: new Date(now + HOUR).toISOString() },
          { id: "3p-5h", usedPercent: 100, resetsAt: new Date(now + HOUR).toISOString() },
        ],
      },
    }),
  ];

  const spares = eligibleSpareAccounts(accounts, now, {
    vendor: "antigravity",
    model: "gemini-pro-orchestrator-neon",
  });
  expect(spares.map((a) => a.id)).toEqual(["acct-3p-only-limited"]);
});
