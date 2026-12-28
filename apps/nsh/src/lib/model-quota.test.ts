import { describe, expect, test } from "vitest";
import type { CairnMachine, MachineAccountEntry } from "../api/types";
import { accountRemainingSummary, eligibleSpareAccounts, modelQuotaBadgeText } from "./model-quota";

const HOUR = 3_600_000;
const DAY = 86_400_000;

function makeAccount(id: string, extra: Partial<MachineAccountEntry> = {}): MachineAccountEntry {
  return {
    id,
    label: id,
    state: "signed-in",
    paused: false,
    ...extra,
  };
}

describe("issue #7791: eligible spare accounts and model picker weekly quota", () => {
  test("eligibleSpareAccounts excludes paused, limited, expired, and suspended accounts", () => {
    const now = Date.now();
    const accounts: MachineAccountEntry[] = [
      makeAccount("acct-healthy", {
        usage: {
          updatedAt: now,
          windows: [
            { id: "gemini-5h", name: "5h", usedPercent: 20, durationMs: 5 * HOUR, resetsAt: new Date(now + HOUR).toISOString() },
            { id: "gemini-weekly", name: "weekly", usedPercent: 35, durationMs: 7 * DAY, resetsAt: new Date(now + 2 * DAY).toISOString() },
          ],
        },
      }),
      makeAccount("acct-paused", { paused: true }),
      makeAccount("acct-limited", { state: "limited", limitedUntil: now + HOUR }),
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
            activeAccountId: "a1",
            accounts: [
              makeAccount("a1", {
                usage: {
                  updatedAt: now,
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
    } as unknown as CairnMachine;

    const geminiQuota = modelQuotaBadgeText("antigravity", "gemini-pro-orchestrator-neon", [machine], null, now);
    expect(geminiQuota).toBe("5h 82% · 7d 64%");

    const claudeOnAgQuota = modelQuotaBadgeText("antigravity", "claude-sonnet-4-6", [machine], null, now);
    expect(claudeOnAgQuota).toBe("7d 10%");

    expect(modelQuotaBadgeText("unknown-provider", "foo", [machine], null, now)).toBeNull();
  });
});
