import { expect, test } from "nsh/test";
import type { CairnMachine, CairnTodo, OarStreamRecord } from "../src/api/types";
import { resolveTaskAccountState } from "../src/lib/task-account";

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

