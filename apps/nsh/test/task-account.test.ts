import { expect, test } from "nsh/test";
import type { CairnMachine, CairnTodo, OarStreamRecord } from "../src/api/types";
import { isSessionRateLimited, resolveTaskAccountState } from "../src/lib/task-account";

const todo: CairnTodo = {
  id: "todo-1",
  title: "Fix backend",
  projectId: "proj-1",
  phase: "running",
  oarSessionId: "sess-1",
  execution: { runtime: "claude", machineId: "m1" },
};

const onlineMachine: CairnMachine = {
  id: "m1",
  name: "Studio Mac",
  online: true,
  capabilities: {
    accounts: {
      claude: {
        activeAccountId: "acc-1",
        canSignIn: true,
        accounts: [
          { id: "acc-1", label: "Work A", identity: "a@example.com" },
          { id: "acc-2", label: "Work B", identity: "b@example.com" },
        ],
      },
    },
  },
};

test("resolves switchable accounts strictly from the session original machine", () => {
  const otherMachine: CairnMachine = {
    id: "m2",
    name: "Other Box",
    online: true,
    capabilities: {
      accounts: {
        claude: {
          activeAccountId: "acc-9",
          accounts: [{ id: "acc-9", label: "Remote Only" }],
        },
      },
    },
  };
  const state = resolveTaskAccountState({
    session: {
      id: "sess-1",
      runtime: "claude",
      status: "active",
      machineId: "m1",
      account: { vendor: "claude", accountId: "acc-1" },
    },
    todo,
    machines: [onlineMachine, otherMachine],
    serverHost: null,
    records: [],
  });

  expect(state.status).toBe("switchable");
  expect(state.hostId).toBe("m1");
  expect(state.hostName).toBe("Studio Mac");
  expect(state.currentAccountId).toBe("acc-1");
  expect(state.otherAccounts.map((a) => a.id)).toEqual(["acc-2"]);
  expect(state.rateLimited).toBe(false);
});

test("reports offline when the execution machine is offline and keeps current account", () => {
  const state = resolveTaskAccountState({
    session: {
      id: "sess-1",
      runtime: "claude",
      status: "active",
      machineId: "m1",
      account: { vendor: "claude", accountId: "acc-1" },
    },
    todo,
    machines: [{ ...onlineMachine, online: false }],
    serverHost: null,
    records: [],
  });

  expect(state.status).toBe("offline");
  expect(state.online).toBe(false);
  expect(state.currentAccountId).toBe("acc-1");
});

test("reports no-other-account when only one account exists on the machine", () => {
  const singleAccountMachine: CairnMachine = {
    ...onlineMachine,
    capabilities: {
      accounts: {
        claude: {
          activeAccountId: "acc-1",
          canSignIn: true,
          accounts: [{ id: "acc-1", label: "Work A" }],
        },
      },
    },
  };
  const state = resolveTaskAccountState({
    session: {
      id: "sess-1",
      runtime: "claude",
      status: "rate_limited",
      machineId: "m1",
      account: { vendor: "claude", accountId: "acc-1" },
    },
    todo,
    machines: [singleAccountMachine],
    serverHost: null,
    records: [],
  });

  expect(state.status).toBe("no-other-account");
  expect(state.canSignIn).toBe(true);
  expect(state.rateLimited).toBe(true);
});

test("uses the latest switched lifecycle record over initial session account and clears unsettled rate limit", () => {
  const records: OarStreamRecord[] = [
    {
      sessionId: "sess-1",
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      kind: "error",
      at: 100,
      payload: { failure: "rate_limited", message: "Quota exhausted" },
    },
    {
      sessionId: "sess-1",
      runEpoch: 2,
      oarSeq: 2,
      globalSeq: 2,
      kind: "lifecycle",
      at: 200,
      payload: {
        event: "account_switch",
        state: "switched",
        vendor: "claude",
        fromAccountId: "acc-1",
        toAccountId: "acc-2",
        automatic: false,
      },
    },
  ];
  const state = resolveTaskAccountState({
    session: {
      id: "sess-1",
      runtime: "claude",
      status: "active",
      machineId: "m1",
      account: { vendor: "claude", accountId: "acc-1" },
    },
    todo,
    machines: [onlineMachine],
    serverHost: null,
    records,
  });

  expect(state.currentAccountId).toBe("acc-2");
  expect(state.rateLimited).toBe(false);
});

test("resolves aliased runtime names via shared canonical vendor selector", () => {
  const state = resolveTaskAccountState({
    session: {
      id: "sess-alias",
      runtime: "claude-code",
      status: "active",
      machineId: "m1",
    },
    todo,
    machines: [onlineMachine],
    serverHost: null,
    records: [],
  });

  expect(state.vendor).toBe("claude");
  expect(state.status).toBe("switchable");
  expect(state.otherAccounts.map((a) => a.id)).toEqual(["acc-2"]);
});

test("scopes rate-limit detection to the active runEpoch so old epoch errors never flash after auto-switch", () => {
  const records: OarStreamRecord[] = [
    {
      sessionId: "sess-1",
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      kind: "error",
      at: 100,
      payload: { failure: "quota", reason: "Individual quota reached" },
    },
  ];
  expect(
    isSessionRateLimited(
      { id: "sess-1", runtime: "antigravity", status: "opening", runEpoch: 2 },
      records,
    ),
  ).toBe(false);
  expect(
    isSessionRateLimited(
      { id: "sess-1", runtime: "antigravity", status: "active", runEpoch: 1 },
      records,
    ),
  ).toBe(true);
});

test("honors session.switchingAccount, filters spares by shared (vendor, model) eligibility, and reports unavailableReason", () => {
  const now = 1_750_000_000_000;
  const hour = 3_600_000;
  const machine: CairnMachine = {
    id: "m1",
    name: "Mac mini",
    online: true,
    capabilities: {
      accounts: {
        antigravity: {
          activeAccountId: "a1",
          canSignIn: true,
          accounts: [
            { id: "a1", label: "Primary", state: "limited", paused: false, limitedUntil: now + hour },
            { id: "a2", label: "Paused", state: "signed-in", paused: true },
            {
              id: "a3",
              label: "Gemini Cooling",
              state: "signed-in",
              paused: false,
              groupHolds: { gemini: { cooldownUntil: now + hour } },
            },
            {
              id: "a4",
              label: "Only 3p Limited",
              state: "limited",
              paused: false,
              groupHolds: { "3p": { limitedUntil: now + hour } },
              usage: {
                updatedAt: now,
                windows: [
                  { id: "gemini-5h", usedPercent: 25, resetsAt: new Date(now + hour).toISOString() },
                  { id: "3p-5h", usedPercent: 100, resetsAt: new Date(now + hour).toISOString() },
                ],
              },
            },
          ],
        },
      },
    },
  };

  const state = resolveTaskAccountState({
    session: {
      id: "sess-ag",
      runtime: "antigravity",
      status: "active",
      runEpoch: 1,
      machineId: "m1",
      model: "gemini-pro-orchestrator-neon",
      switchingAccount: true,
      account: { vendor: "antigravity", accountId: "a1" },
    },
    todo: { ...todo, execution: { runtime: "antigravity", machineId: "m1" } },
    machines: [machine],
    serverHost: null,
    records: [],
    now,
  });
  expect(state.switching).toBe(true);
  expect(state.eligibleSpares.map((a) => a.id)).toEqual(["a4"]);
  expect(state.unavailableReason).toBeNull();

  const noneAvailable = resolveTaskAccountState({
    session: {
      id: "sess-ag",
      runtime: "antigravity",
      status: "rate_limited",
      runEpoch: 1,
      machineId: "m1",
      model: "gemini-pro-orchestrator-neon",
      account: { vendor: "antigravity", accountId: "a1" },
    },
    todo: { ...todo, execution: { runtime: "antigravity", machineId: "m1" } },
    machines: [
      {
        ...machine,
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: "a1",
              canSignIn: true,
              accounts: [
                { id: "a1", label: "Primary", state: "limited", paused: false, limitedUntil: now + hour },
                { id: "a2", label: "Paused", state: "signed-in", paused: true },
                {
                  id: "a3",
                  label: "Gemini Cooling",
                  state: "signed-in",
                  paused: false,
                  groupHolds: { gemini: { cooldownUntil: now + hour } },
                },
              ],
            },
          },
        },
      },
    ],
    serverHost: null,
    records: [],
    now,
  });
  expect(noneAvailable.eligibleSpares).toEqual([]);
  expect(noneAvailable.unavailableReason).toBe("all-paused-or-cooling");
});

