import { expect, test } from "nsh/test";
import type { CairnBootstrap, CairnOarSession } from "../src/api/types";
import { setLocale } from "../src/i18n";
import {
  matchesTerminalAccountSwitch,
  reduceActiveAccountSwitches,
  resolveAccountSwitchNoticeMessage,
} from "../src/lib/account-switch-notice";

const BOOT: Pick<CairnBootstrap, "machines"> = {
  machines: [
    {
      id: "m1",
      name: "Mac mini",
      online: true,
      capabilities: {
        accounts: {
          antigravity: {
            accounts: [
              { id: "acct-1", label: "Work A", status: "rate_limited", active: true },
              { id: "acct-2", label: "Work B", status: "ready", active: false },
            ],
          },
        },
      },
    } as CairnBootstrap["machines"][number],
  ],
};

test("adds switching entry on account_switch switching SSE and formats localized notice", () => {
  setLocale("en-US");
  const next = reduceActiveAccountSwitches(
    [],
    {
      type: "account_switch",
      state: "switching",
      automatic: true,
      machineId: "m1",
      vendor: "antigravity",
      fromAccountId: "acct-1",
      sessionIds: ["sess-1"],
    },
    BOOT,
  );
  expect(next).toHaveLength(1);
  expect(next[0]?.fromLabel).toBe("Work A");
  expect(resolveAccountSwitchNoticeMessage({ activeSwitches: next, boot: BOOT })).toBe(
    "Work A is out of quota; switching account…",
  );

  setLocale("zh-CN");
  expect(resolveAccountSwitchNoticeMessage({ activeSwitches: next, boot: BOOT })).toBe(
    "Work A 额度已用完，正在换账号…",
  );
});

test("clears switching entry on switched, aborted, blocked, and completed SSE events", () => {
  const active = reduceActiveAccountSwitches(
    [],
    {
      type: "account_switch",
      state: "switching",
      automatic: true,
      machineId: "m1",
      vendor: "antigravity",
      fromAccountId: "acct-1",
      sessionIds: ["sess-1"],
    },
    BOOT,
  );
  for (const state of ["switched", "aborted", "blocked", "completed"]) {
    const cleared = reduceActiveAccountSwitches(
      active,
      { type: "account_switch", state, machineId: "m1", vendor: "antigravity", sessionIds: ["sess-1"] },
      BOOT,
    );
    expect(cleared).toHaveLength(0);
    expect(resolveAccountSwitchNoticeMessage({ activeSwitches: cleared, boot: BOOT })).toBeNull();
  }
});

test("derives notice from session.switchingAccount and clears on terminal account_switch event", () => {
  setLocale("zh-CN");
  const session: CairnOarSession = {
    id: "sess-1",
    runtime: "antigravity",
    status: "active",
    machineId: "m1",
    switchingAccount: true,
    account: { vendor: "antigravity", accountId: "acct-1" },
  };
  expect(
    resolveAccountSwitchNoticeMessage({ activeSwitches: [], sessions: [session], boot: BOOT }),
  ).toBe("Work A 额度已用完，正在换账号…");
  expect(
    matchesTerminalAccountSwitch(session, {
      type: "account_switch",
      state: "switched",
      machineId: "m1",
      vendor: "antigravity",
      sessionIds: ["sess-1"],
    }),
  ).toBe(true);
  expect(
    matchesTerminalAccountSwitch(session, {
      type: "account_switch",
      state: "switching",
      machineId: "m1",
      vendor: "antigravity",
      sessionIds: ["sess-1"],
    }),
  ).toBe(false);
});
