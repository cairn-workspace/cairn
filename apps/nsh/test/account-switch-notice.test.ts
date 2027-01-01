import { expect, test } from "nsh/test";
import type { CairnMachine, CairnOarSession, CairnTodo, OarStreamRecord } from "../src/api/types";
import {
  pruneActiveAccountSwitchesForSession,
  reduceActiveAccountSwitches,
  resolveAccountSwitchNotice,
} from "../src/lib/account-switch-notice";
import { isTaskAccountSwitching, resolveTaskAccountState, taskAccountSwitchStoppedReason } from "../src/lib/task-account";

const NOW = 1_750_000_000_000;
const HOUR = 3_600_000;

const multiAccountMachine: CairnMachine = {
  id: "m1",
  name: "Studio Mac",
  online: true,
  capabilities: {
    accounts: {
      antigravity: {
        activeAccountId: "acct-1",
        canSignIn: true,
        accounts: [
          { id: "acct-1", label: "Work A", identity: "alpha@example.com", state: "limited", paused: false, limitedUntil: NOW + HOUR },
          { id: "acct-2", label: "Work B", identity: "beta@example.com", state: "signed-in", paused: false },
        ],
      },
    },
  },
};

const singleAccountMachine: CairnMachine = {
  id: "m2",
  name: "Solo Mac",
  online: true,
  capabilities: {
    accounts: {
      antigravity: {
        activeAccountId: "acct-solo",
        canSignIn: true,
        accounts: [
          { id: "acct-solo", label: "Solo", identity: "solo@example.com", state: "limited", paused: false, limitedUntil: NOW + HOUR },
        ],
      },
    },
  },
};

const baseTodo: CairnTodo = {
  id: "t1",
  title: "Task 1",
  projectId: "p1",
  phase: "building",
  oarSessionId: "sess-1",
  execution: { runtime: "antigravity", machineId: "m1", modelId: "gemini-pro-orchestrator-neon" },
};

test("reduceActiveAccountSwitches tracks switching, deduplicates, handles chains, and clears terminal events", () => {
  const afterStart = reduceActiveAccountSwitches([], {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    state: "switching",
    automatic: true,
    sessionIds: ["sess-1"],
  });
  expect(afterStart).toHaveLength(1);
  expect(afterStart[0]).toMatchObject({
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    sessionIds: ["sess-1"],
  });

  const afterDup = reduceActiveAccountSwitches(afterStart, {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    state: "switching",
    automatic: true,
    sessionIds: ["sess-1"],
  });
  expect(afterDup).toHaveLength(1);

  const afterChain = reduceActiveAccountSwitches(afterStart, {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-2",
    state: "switching",
    automatic: true,
    sessionIds: ["sess-1"],
  });
  expect(afterChain).toHaveLength(1);
  expect(afterChain[0]?.fromAccountId).toBe("acct-2");

  const afterSwitchedBySession = reduceActiveAccountSwitches(afterChain, {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    toAccountId: "acct-3",
    state: "switched",
    automatic: true,
    sessionIds: ["sess-1"],
  });
  expect(afterSwitchedBySession).toEqual([]);

  const withoutSessionIds = reduceActiveAccountSwitches([], {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    state: "switching",
    automatic: true,
  });
  expect(
    reduceActiveAccountSwitches(withoutSessionIds, {
      type: "account_switch",
      machineId: "m1",
      vendor: "antigravity",
      fromAccountId: "acct-1",
      state: "aborted",
      automatic: true,
      reason: "setting-disabled",
    }),
  ).toEqual([]);
  expect(
    reduceActiveAccountSwitches(withoutSessionIds, {
      type: "account_switch",
      machineId: "m1",
      vendor: "antigravity",
      fromAccountId: "acct-1",
      state: "blocked",
      automatic: true,
      reason: "no-account",
    }),
  ).toEqual([]);
  expect(
    reduceActiveAccountSwitches(withoutSessionIds, {
      type: "account_switch",
      machineId: "m1",
      vendor: "antigravity",
      fromAccountId: "acct-1",
      state: "completed",
      automatic: true,
    }),
  ).toEqual([]);
});

test("pruneActiveAccountSwitchesForSession removes entries when refreshed session is no longer switching", () => {
  const initial = reduceActiveAccountSwitches([], {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    state: "switching",
    automatic: true,
    sessionIds: ["sess-1"],
  });
  const stillSwitching = pruneActiveAccountSwitchesForSession(initial, "sess-1", true);
  expect(stillSwitching).toBe(initial);

  const cleared = pruneActiveAccountSwitchesForSession(initial, "sess-1", false);
  expect(cleared).toEqual([]);

  const multi = reduceActiveAccountSwitches([], {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    state: "switching",
    automatic: true,
    sessionIds: ["sess-1", "sess-2"],
  });
  const partial = pruneActiveAccountSwitchesForSession(multi, "sess-1", false);
  expect(partial).toHaveLength(1);
  expect(partial[0]?.sessionIds).toEqual(["sess-2"]);
});

test("isTaskAccountSwitching and taskAccountSwitchStoppedReason share one source of truth", () => {
  const switchingSession: CairnOarSession = {
    id: "sess-1",
    runtime: "antigravity",
    status: "active",
    runEpoch: 1,
    machineId: "m1",
    model: "gemini-pro-orchestrator-neon",
    switchingAccount: true,
    account: { vendor: "antigravity", accountId: "acct-1" },
  };
  const switchingState = resolveTaskAccountState({
    session: switchingSession,
    todo: baseTodo,
    machines: [multiAccountMachine],
    serverHost: null,
    records: [],
    now: NOW,
  });
  expect(taskAccountSwitchStoppedReason(switchingState, true)).toBeNull();
  expect(isTaskAccountSwitching(switchingState, true)).toBe(true);

  const stoppedRecords: OarStreamRecord[] = [
    {
      sessionId: "sess-1",
      runEpoch: 1,
      oarSeq: 0,
      globalSeq: 1,
      kind: "lifecycle",
      at: NOW,
      payload: {
        event: "account_switch",
        state: "aborted",
        vendor: "antigravity",
        fromAccountId: "acct-1",
        automatic: true,
        reason: "setting-disabled",
      },
    },
  ];
  const stoppedState = resolveTaskAccountState({
    session: { ...switchingSession, switchingAccount: false, status: "rate_limited" },
    todo: baseTodo,
    machines: [multiAccountMachine],
    serverHost: null,
    records: stoppedRecords,
    now: NOW,
  });
  expect(taskAccountSwitchStoppedReason(stoppedState, true)).toBe("setting-disabled");
  expect(isTaskAccountSwitching(stoppedState, true)).toBe(false);
});

test("resolveAccountSwitchNotice handles focused switching, rate_limited/aborted hidden, background SSE, and fallbacks", () => {
  const focusedSwitching = resolveTaskAccountState({
    session: {
      id: "sess-1",
      runtime: "antigravity",
      status: "active",
      runEpoch: 1,
      machineId: "m1",
      model: "gemini-pro-orchestrator-neon",
      switchingAccount: true,
      account: { vendor: "antigravity", accountId: "acct-1" },
    },
    todo: baseTodo,
    machines: [multiAccountMachine],
    serverHost: null,
    records: [],
    now: NOW,
  });
  expect(
    resolveAccountSwitchNotice({
      focusedState: focusedSwitching,
      automaticSwitchingEnabled: true,
      activeSwitches: [],
      machines: [multiAccountMachine],
      serverHost: null,
    }),
  ).toEqual({
    visible: true,
    message: "Work A 额度用完，正在换账号…",
  });

  const focusedSingle = resolveTaskAccountState({
    session: {
      id: "sess-2",
      runtime: "antigravity",
      status: "active",
      runEpoch: 1,
      machineId: "m2",
      model: "gemini-pro-orchestrator-neon",
      switchingAccount: true,
      account: { vendor: "antigravity", accountId: "acct-solo" },
    },
    todo: { ...baseTodo, id: "t2", oarSessionId: "sess-2", execution: { runtime: "antigravity", machineId: "m2" } },
    machines: [singleAccountMachine],
    serverHost: null,
    records: [],
    now: NOW,
  });
  expect(
    resolveAccountSwitchNotice({
      focusedState: focusedSingle,
      automaticSwitchingEnabled: true,
      activeSwitches: [],
      machines: [singleAccountMachine],
      serverHost: null,
    }),
  ).toEqual({
    visible: true,
    message: "Antigravity 额度用完，正在换账号…",
  });

  const focusedRateLimited = resolveTaskAccountState({
    session: {
      id: "sess-1",
      runtime: "antigravity",
      status: "rate_limited",
      runEpoch: 1,
      machineId: "m1",
      model: "gemini-pro-orchestrator-neon",
      account: { vendor: "antigravity", accountId: "acct-1" },
    },
    todo: baseTodo,
    machines: [multiAccountMachine],
    serverHost: null,
    records: [],
    now: NOW,
  });
  expect(
    resolveAccountSwitchNotice({
      focusedState: focusedRateLimited,
      automaticSwitchingEnabled: true,
      activeSwitches: [],
      machines: [multiAccountMachine],
      serverHost: null,
    }),
  ).toEqual({
    visible: false,
    message: "",
  });

  const backgroundSwitch = reduceActiveAccountSwitches([], {
    type: "account_switch",
    machineId: "m1",
    vendor: "antigravity",
    fromAccountId: "acct-1",
    state: "switching",
    automatic: true,
    sessionIds: ["sess-bg"],
  });
  expect(
    resolveAccountSwitchNotice({
      focusedState: null,
      automaticSwitchingEnabled: true,
      activeSwitches: backgroundSwitch,
      machines: [multiAccountMachine],
      serverHost: null,
    }),
  ).toEqual({
    visible: true,
    message: "Work A 额度用完，正在换账号…",
  });

  const unknownFallback = reduceActiveAccountSwitches([], {
    type: "account_switch",
    machineId: "missing",
    vendor: "antigravity",
    fromAccountId: "acct-x",
    state: "switching",
    automatic: true,
  });
  expect(
    resolveAccountSwitchNotice({
      focusedState: null,
      automaticSwitchingEnabled: true,
      activeSwitches: unknownFallback,
      machines: [],
      serverHost: null,
    }),
  ).toEqual({
    visible: true,
    message: "正在换账号…",
  });
});
