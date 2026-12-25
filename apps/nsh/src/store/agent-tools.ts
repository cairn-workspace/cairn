import { signal } from "nsh";
import {
  fetchAgentToolsSettings,
  patchAgentToolsSettings,
  type AgentToolGroupId,
  type AgentToolsSettings,
} from "../api/settings-and-integrations";
import type { HostConfig } from "../api/types";
import { t } from "../i18n";
import { RequestError } from "../lib/request-error";
import { bootstrapData, hostConfig } from "./app-store";

export type AgentToolsLoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; settings: AgentToolsSettings };

export interface AgentToolsEndpoint {
  host: HostConfig;
  teamId: string;
  key: string;
}

export interface AgentToolsStoreDeps {
  getEndpoint: () => AgentToolsEndpoint | null;
  fetchSettings: (host: HostConfig, teamId: string) => Promise<AgentToolsSettings>;
  patchSettings: (
    host: HostConfig,
    teamId: string,
    groups: Partial<Record<AgentToolGroupId, boolean>>,
  ) => Promise<AgentToolsSettings>;
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function defaultEndpoint(): AgentToolsEndpoint | null {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  return host && teamId ? { host, teamId, key: `${host.url} ${teamId}` } : null;
}

export function createAgentToolsController(deps: AgentToolsStoreDeps) {
  const loaded = signal<{ from: string; settings: AgentToolsSettings } | null>(null);
  const error = signal<{ from: string; message: string } | null>(null);
  const pending = signal<ReadonlySet<AgentToolGroupId>>(new Set());
  let loadSeq = 0;

  const state = (): AgentToolsLoadState => {
    const at = deps.getEndpoint();
    if (!at) return { status: "loading" };
    const held = loaded();
    if (held && held.from === at.key) {
      return { status: "ready", settings: held.settings };
    }
    const failed = error();
    if (failed && failed.from === at.key) {
      return { status: "error", message: failed.message };
    }
    return { status: "loading" };
  };

  const pendingGroups = (): ReadonlySet<AgentToolGroupId> => pending();

  const load = async (opts?: { force?: boolean }): Promise<void> => {
    const at = deps.getEndpoint();
    if (!at) return;
    const seq = ++loadSeq;
    error.set(null);
    if (opts?.force && loaded()?.from === at.key) {
      loaded.set(null);
    }
    try {
      const settings = await deps.fetchSettings(at.host, at.teamId);
      if (seq !== loadSeq) return;
      loaded.set({ from: at.key, settings });
      error.set(null);
    } catch (err) {
      if (seq !== loadSeq) return;
      if (loaded()?.from === at.key) {
        loaded.set(null);
      }
      const message =
        err instanceof RequestError && err.status === 404
          ? t("storeWeb.unsupportedVersion")
          : reasonOf(err);
      error.set({ from: at.key, message });
    }
  };

  const toggleGroup = async (group: AgentToolGroupId, enabled: boolean): Promise<string | null> => {
    const at = deps.getEndpoint();
    if (!at) return t("storeWeb.notConnected");
    const held = loaded();
    if (!held || held.from !== at.key) return t("settings.agentTools.loadError");
    if (pending().has(group)) return null;

    const previous = held.settings;
    const optimistic: AgentToolsSettings = {
      ...previous,
      groups: { ...previous.groups, [group]: enabled },
    };
    loaded.set({ from: at.key, settings: optimistic });

    const nextPending = new Set(pending());
    nextPending.add(group);
    pending.set(nextPending);

    try {
      const confirmed = await deps.patchSettings(at.host, at.teamId, { [group]: enabled });
      if (deps.getEndpoint()?.key === at.key) {
        loaded.set({ from: at.key, settings: confirmed });
      }
      return null;
    } catch (err) {
      if (deps.getEndpoint()?.key === at.key) {
        const current = loaded();
        if (current && current.from === at.key) {
          loaded.set({
            from: at.key,
            settings: {
              ...current.settings,
              groups: { ...current.settings.groups, [group]: previous.groups[group] },
            },
          });
        }
      }
      return reasonOf(err);
    } finally {
      const done = new Set(pending());
      done.delete(group);
      pending.set(done);
    }
  };

  const reset = () => {
    loadSeq += 1;
    loaded.set(null);
    error.set(null);
    pending.set(new Set());
  };

  return { state, pendingGroups, load, toggleGroup, reset };
}

const controller = createAgentToolsController({
  getEndpoint: defaultEndpoint,
  fetchSettings: fetchAgentToolsSettings,
  patchSettings: (host, teamId, groups) => patchAgentToolsSettings(host, teamId, { groups }),
});

export const agentToolsState = controller.state;
export const agentToolsPendingGroups = controller.pendingGroups;
export const loadAgentTools = controller.load;
export const toggleAgentToolGroup = controller.toggleGroup;
