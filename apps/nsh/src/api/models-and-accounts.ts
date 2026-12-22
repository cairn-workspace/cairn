import type {
  AccountLoginStatus,
  MachineVendorAccounts,
  HostConfig,
} from "./types";
import { cairnFetch } from "./http";

export function putTopModels(
  host: HostConfig,
  teamId: string,
  models: readonly { provider: string; modelId: string; thinkingLevel: string | null }[],
  updatedAt: number | null,
): Promise<{ models: { provider: string; modelId: string; thinkingLevel: string | null }[] | null; updatedAt: number | null }> {
  const cleanOrigin = host.url.replace(/\/+$/, "");
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/top-models`, {
    method: "PUT",
    headers: { Origin: cleanOrigin },
    body: { models, updatedAt },
  });
}

export function setActiveMachineAccount(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  accountId: string,
): Promise<{ runningSessions?: { busy?: boolean }[] }> {
  return cairnFetch(host, `${accountsPath(teamId, hostId)}/${encodeURIComponent(vendor)}/active`, {
    method: "PUT",
    body: { accountId },
  });
}

const accountsPath = (teamId: string, hostId: string) =>
  `/api/teams/${encodeURIComponent(teamId)}/machines/${encodeURIComponent(hostId)}/accounts`;

export async function fetchHostAccounts(
  host: HostConfig,
  teamId: string,
  hostId: string,
): Promise<Record<string, MachineVendorAccounts> | null> {
  const body = await cairnFetch<{ accounts?: Record<string, MachineVendorAccounts> | null }>(host, accountsPath(teamId, hostId));
  return body.accounts ?? null;
}

export function startAccountLogin(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  options: { mode?: "import" | "replace"; accountId?: string; label?: string } = {},
): Promise<{ loginId: string }> {
  return cairnFetch(host, `${accountsPath(teamId, hostId)}/${encodeURIComponent(vendor)}/login`, {
    method: "POST",
    body: options,
  });
}

export function renameHostAccount(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  accountId: string,
  label: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    `${accountsPath(teamId, hostId)}/${encodeURIComponent(vendor)}/${encodeURIComponent(accountId)}`,
    { method: "PATCH", body: { label } },
  );
}

export function reorderHostAccounts(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  accountIds: readonly string[],
): Promise<unknown> {
  return cairnFetch(
    host,
    `${accountsPath(teamId, hostId)}/${encodeURIComponent(vendor)}/order`,
    { method: "PUT", body: { accountIds: [...accountIds] } },
  );
}

export function saveProviderOrder(
  host: HostConfig,
  teamId: string,
  order: readonly string[],
): Promise<{ order: string[] }> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/provider-order`, {
    method: "PUT",
    body: { order: [...order] },
  });
}

export function checkRuntimeUpdates(
  host: HostConfig,
  teamId: string,
  options: { machineId?: string; runtime?: string } = {},
): Promise<{ ok: boolean; machines: string[] }> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/providers/runtimes/check-updates`, {
    method: "POST",
    body: options,
  });
}

export function triggerRuntimeUpdate(
  host: HostConfig,
  teamId: string,
  runtime: string,
  machineId?: string,
): Promise<{ ok: boolean; machines: string[] }> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/providers/runtimes/${encodeURIComponent(runtime)}/update`,
    { method: "POST", body: machineId ? { machineId } : {} },
  );
}

export function deleteHostAccount(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  accountId: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    `${accountsPath(teamId, hostId)}/${encodeURIComponent(vendor)}/${encodeURIComponent(accountId)}`,
    { method: "DELETE" },
  );
}

export function pollAccountLogin(host: HostConfig, teamId: string, hostId: string, loginId: string): Promise<AccountLoginStatus> {
  return cairnFetch(host, `${accountsPath(teamId, hostId)}/logins/${encodeURIComponent(loginId)}`);
}

export function submitAccountLoginCode(
  host: HostConfig,
  teamId: string,
  hostId: string,
  loginId: string,
  code: string,
): Promise<unknown> {
  return cairnFetch(host, `${accountsPath(teamId, hostId)}/logins/${encodeURIComponent(loginId)}/code`, {
    method: "POST",
    body: { code },
  });
}

export function cancelAccountLogin(host: HostConfig, teamId: string, hostId: string, loginId: string): Promise<unknown> {
  return cairnFetch(host, `${accountsPath(teamId, hostId)}/logins/${encodeURIComponent(loginId)}/cancel`, { method: "POST" });
}

export function testProvider(
  host: HostConfig,
  teamId: string,
  providerId: string,
  model?: string,
): Promise<{ ok?: boolean; status?: string; latencyMs?: number | null; error?: string | null; reason?: string | null }> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/providers/${encodeURIComponent(providerId)}/test`,
    { method: "POST", body: model ? { model } : {} },
  );
}

export function testSubscriptionModel(
  host: HostConfig,
  teamId: string,
  vendor: string,
  model: string,
): Promise<{ ok?: boolean; status?: string; latencyMs?: number | null; error?: string | null; reason?: string | null }> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/subscription-models/${encodeURIComponent(vendor)}/test`,
    { method: "POST", body: { model } },
  );
}

export function updateTopModels(
  host: HostConfig,
  teamId: string,
  models: { provider: string; modelId: string; thinkingLevel?: string | null }[],
): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/top-models`, {
    method: "PUT",
    body: {
      models: models.map((m) => ({ ...m, thinkingLevel: m.thinkingLevel ?? null })),
    },
  });
}

export interface CreateProviderInput {
  providerId: string;
  label: string;
  baseUrl: string;
  api: "anthropic-messages" | "openai-completions" | "openai-responses";
  apiKey?: string | null;
  models?: { id: string; label?: string }[];
}

export function createCairnProvider(
  host: HostConfig,
  teamId: string,
  body: CreateProviderInput,
): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/providers`, {
    method: "POST",
    body,
  });
}

export interface OllamaProbeResult {
  reachable: boolean;
  url: string;
  models: string[];
  error?: string;
}

export async function probeOllama(rawBaseUrl = "http://127.0.0.1:11434"): Promise<OllamaProbeResult> {
  const url = rawBaseUrl.trim().replace(/\/+$/, "") || "http://127.0.0.1:11434";
  try {
    const res = await fetch(`${url}/api/tags`, { method: "GET" });
    if (!res.ok) {
      return { reachable: false, url, models: [], error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { models?: { name?: string; model?: string }[] };
    const models = (data.models ?? []).map((m) => m.name ?? m.model ?? "").filter((n) => n.length > 0);
    return { reachable: true, url, models };
  } catch (err) {
    return {
      reachable: false,
      url,
      models: [],
      error: err instanceof Error ? err.message : "未检测到本机 Ollama 服务",
    };
  }
}

