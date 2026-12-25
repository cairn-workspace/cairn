import { describe, expect, test } from "nsh/test";
import type { AgentToolGroupId, AgentToolsSettings } from "../src/api/settings-and-integrations";
import type { HostConfig } from "../src/api/types";
import { AGENT_SAFETY_CATEGORIES, AGENT_TOOL_GROUPS } from "../src/components/AgentToolsSection";
import { RequestError } from "../src/lib/request-error";
import { createAgentToolsController, type AgentToolsEndpoint } from "../src/store/agent-tools";

const HOST: HostConfig = {
  id: "h-demo",
  name: "Mac mini",
  url: "https://mac-mini.tail-demo.example.com",
  token: "token-demo",
  source: "paired",
};

const ENDPOINT: AgentToolsEndpoint = {
  host: HOST,
  teamId: "team-demo",
  key: `${HOST.url} team-demo`,
};

const BASE_SETTINGS: AgentToolsSettings = {
  groups: {
    "read-settings": true,
    "switch-runtime": true,
    "workspace-ops": true,
    "confirm-actions": false,
  },
  policySummary: {
    groupCounts: {
      "read-settings": 14,
      "switch-runtime": 6,
      "workspace-ops": 11,
      "confirm-actions": 5,
    },
    riskCounts: {
      low: 31,
      confirm: 5,
      forbid: 7,
    },
    blockedOps: [
      "secrets.readRaw",
      "accounts.delete",
      "machines.remove",
      "billing.updatePlan",
      "billing.toggleExtraUsage",
      "auth.signOut",
      "server.reset",
    ],
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("agent-tools settings contract and state transitions", () => {
  test("declares exact 4 group ids and 3 safety forbid categories", () => {
    expect(AGENT_TOOL_GROUPS.map((g) => g.id)).toEqual([
      "read-settings",
      "switch-runtime",
      "workspace-ops",
      "confirm-actions",
    ]);
    expect(AGENT_TOOL_GROUPS.map((g) => g.risk)).toEqual(["low", "low", "low", "confirm"]);
    expect(AGENT_SAFETY_CATEGORIES.map((c) => c.id)).toEqual([
      "secrets",
      "account-deletion",
      "billing",
    ]);
  });

  test("stays in explicit loading state until initial GET resolves to ready", async () => {
    const req = deferred<AgentToolsSettings>();
    const ctrl = createAgentToolsController({
      getEndpoint: () => ENDPOINT,
      fetchSettings: () => req.promise,
      patchSettings: async () => BASE_SETTINGS,
    });

    expect(ctrl.state()).toEqual({ status: "loading" });
    const loadingPromise = ctrl.load();
    expect(ctrl.state()).toEqual({ status: "loading" });

    req.resolve(BASE_SETTINGS);
    await loadingPromise;
    expect(ctrl.state()).toEqual({ status: "ready", settings: BASE_SETTINGS });
  });

  test("applies optimistic toggle immediately and confirms with server PATCH payload", async () => {
    const patchReq = deferred<AgentToolsSettings>();
    const sent: Partial<Record<AgentToolGroupId, boolean>>[] = [];
    const ctrl = createAgentToolsController({
      getEndpoint: () => ENDPOINT,
      fetchSettings: async () => BASE_SETTINGS,
      patchSettings: (_host, _teamId, groups) => {
        sent.push(groups);
        return patchReq.promise;
      },
    });

    await ctrl.load();
    const togglePromise = ctrl.toggleGroup("confirm-actions", true);

    const optimisticState = ctrl.state();
    expect(optimisticState.status).toBe("ready");
    if (optimisticState.status === "ready") {
      expect(optimisticState.settings.groups["confirm-actions"]).toBe(true);
    }
    expect(ctrl.pendingGroups().has("confirm-actions")).toBe(true);
    expect(sent).toEqual([{ "confirm-actions": true }]);

    const confirmed: AgentToolsSettings = {
      ...BASE_SETTINGS,
      groups: { ...BASE_SETTINGS.groups, "confirm-actions": true },
    };
    patchReq.resolve(confirmed);
    const problem = await togglePromise;

    expect(problem).toBeNull();
    expect(ctrl.pendingGroups().size).toBe(0);
    expect(ctrl.state()).toEqual({ status: "ready", settings: confirmed });
  });

  test("reverts optimistic toggle and returns error when PATCH fails", async () => {
    const ctrl = createAgentToolsController({
      getEndpoint: () => ENDPOINT,
      fetchSettings: async () => BASE_SETTINGS,
      patchSettings: async () => {
        throw new Error("Server rejected update");
      },
    });

    await ctrl.load();
    const problem = await ctrl.toggleGroup("switch-runtime", false);

    expect(problem).toBe("Server rejected update");
    expect(ctrl.pendingGroups().size).toBe(0);
    const after = ctrl.state();
    expect(after.status).toBe("ready");
    if (after.status === "ready") {
      expect(after.settings.groups["switch-runtime"]).toBe(true);
    }
  });

  test("transitions loading -> error -> retry -> ready without conflating error with empty", async () => {
    let attempt = 0;
    const ctrl = createAgentToolsController({
      getEndpoint: () => ENDPOINT,
      fetchSettings: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new RequestError(503, "Backend temporarily unavailable");
        }
        return BASE_SETTINGS;
      },
      patchSettings: async () => BASE_SETTINGS,
    });

    await ctrl.load();
    const failed = ctrl.state();
    expect(failed.status).toBe("error");
    if (failed.status === "error") {
      expect(failed.message).toContain("Backend temporarily unavailable");
    }

    await ctrl.load({ force: true });
    expect(ctrl.state()).toEqual({ status: "ready", settings: BASE_SETTINGS });
  });
});
