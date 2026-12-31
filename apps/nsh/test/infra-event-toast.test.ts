import { expect, test } from "nsh/test";
import type { CairnBootstrap } from "../src/api/types";
import { infraEventToast } from "../src/lib/infra-event-toast";

const baseBoot: Pick<CairnBootstrap, "machines"> = {
  machines: [
    {
      id: "m1",
      name: "MacBook",
      online: true,
      lastSeenAt: 0,
      capabilities: {
        accounts: {
          claude: {
            activeAccountId: "a1",
            accounts: [
              { id: "a1", label: "xmon267", state: "signed-in" },
              { id: "a2", label: "xmon345", state: "signed-in" },
            ],
          },
        },
      },
    },
  ],
};

test("infraEventToast surfaces transient toast on machine online/offline transition only", () => {
  const offline = infraEventToast(baseBoot, {
    type: "machine_presence",
    machineId: "m1",
    online: false,
    offlineReason: "sleep",
  });
  expect(offline?.tone).toBe("warn");
  expect(offline?.message).toContain("MacBook");

  const unchanged = infraEventToast(baseBoot, {
    type: "machine_presence",
    machineId: "m1",
    online: true,
  });
  expect(unchanged).toBeNull();

  const offlineBoot: Pick<CairnBootstrap, "machines"> = {
    machines: [{ ...baseBoot.machines[0]!, online: false }],
  };
  const online = infraEventToast(offlineBoot, {
    type: "machine_presence",
    machineId: "m1",
    online: true,
  });
  expect(online?.tone).toBe("ok");
  expect(online?.message).toContain("MacBook");
});

test("infraEventToast surfaces transient toast for automatic account switch realtime event", () => {
  const switched = infraEventToast(baseBoot, {
    type: "account_switch",
    machineId: "m1",
    vendor: "claude",
    fromAccountId: "a1",
    toAccountId: "a2",
    state: "switched",
    automatic: true,
    sessionIds: ["s1"],
  });
  expect(switched?.tone).toBe("info");
  expect(switched?.message).toContain("xmon267");
  expect(switched?.message).toContain("xmon345");

  const manual = infraEventToast(baseBoot, {
    type: "account_switch",
    machineId: "m1",
    vendor: "claude",
    fromAccountId: "a1",
    toAccountId: "a2",
    state: "switched",
    automatic: false,
  });
  expect(manual).toBeNull();
});
