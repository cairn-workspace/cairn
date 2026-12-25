import { describe, expect, test } from "nsh/test";
import { CAIRN_API_OPS, summarizeAgentToolPolicies } from "../../../packages/shared/src/client-api/index";
import type { AgentToolGroupId, AgentToolsSettings } from "../src/api/settings-and-integrations";
import type { HostConfig } from "../src/api/types";
import { AGENT_TOOL_GROUP_OPS, AGENT_TOOL_GROUPS, groupAgentToolOps } from "../src/components/AgentToolsSection";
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

const BASE_GROUPS: Record<AgentToolGroupId, boolean> = {
  "read-settings": true,
  "switch-runtime": true,
  "workspace-ops": true,
  "confirm-actions": false,
};

const BASE_SETTINGS: AgentToolsSettings = {
  groups: BASE_GROUPS,
  policySummary: summarizeAgentToolPolicies(BASE_GROUPS),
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
  test("declares exact 4 group ids and derives non-forbid per-group ops from CAIRN_API_OPS", () => {
    expect(AGENT_TOOL_GROUPS.map((g) => g.id)).toEqual([
      "read-settings",
      "switch-runtime",
      "workspace-ops",
      "confirm-actions",
    ]);
    expect(AGENT_TOOL_GROUPS.map((g) => g.risk)).toEqual(["low", "low", "low", "confirm"]);

    const grouped = groupAgentToolOps(CAIRN_API_OPS);
    expect(grouped).toEqual(AGENT_TOOL_GROUP_OPS);

    const expectedAllowedCount = CAIRN_API_OPS.filter((op) => op.agentPolicy.risk !== "forbid").length;
    const groupedCount = AGENT_TOOL_GROUPS.reduce((sum, g) => sum + grouped[g.id].length, 0);
    expect(groupedCount).toBe(expectedAllowedCount);

    for (const g of AGENT_TOOL_GROUPS) {
      expect(grouped[g.id].length).toBeGreaterThan(0);
      for (const item of grouped[g.id]) {
        expect(item.id.length).toBeGreaterThan(0);
        expect(item.summary.length).toBeGreaterThan(0);
      }
    }

    expect(grouped["read-settings"].some((op) => op.id === "settings.agent-snapshot")).toBe(true);
    expect(grouped["switch-runtime"].some((op) => op.id === "todos.resume")).toBe(true);
    expect(grouped["workspace-ops"].some((op) => op.id === "todos.create")).toBe(true);
    expect(grouped["confirm-actions"].some((op) => op.id === "todos.delete")).toBe(true);

    const allIds = new Set(AGENT_TOOL_GROUPS.flatMap((g) => grouped[g.id].map((op) => op.id)));
    for (const op of CAIRN_API_OPS) {
      if (op.agentPolicy.risk === "forbid") {
        expect(allIds.has(op.id)).toBe(false);
      }
    }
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
