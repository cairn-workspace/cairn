import type { BatchImportApiKeysRequest, BatchImportApiKeysResponse } from "../../../../packages/shared/src/models/api-key-batch";
import { accountRoutingModePath, chiefCompactionSummaryPath, providerBatchImportPath } from "../../../../packages/shared/src/protocol/client-api/types";
import {
  accountLimitResetPath,
  accountLoginsRefreshPath,
  accountQuotaEnsureFreshPath,
  machineAccountsPath,
  teamHarnessVersionsPath,
  teamPath,
  teamProviderOrderPath,
  teamProviderPath,
  teamProviderRuntimesCheckUpdatesPath,
  teamProviderRuntimeUpdatePath,
  teamProvidersPath,
  teamProviderTestPath,
  teamSubscriptionModelTestPath,
  teamTopModelsOrganizePath,
  teamTopModelsOrganizeStatusPath,
  teamTopModelsPath,
  teamTopModelsSettingsPath,
} from "../../../../packages/shared/src/protocol/client-api/index";
import type { AccountRoutingMode } from "../../../../packages/shared/src/models/account-weight";
import type { CompactionSummaryResponse } from "../../../../packages/shared/src/protocol/message";
import type {
  AccountLoginStatus,
  CairnTeam,
  MachineAccountEntry,
  MachineVendorAccounts,
  HostConfig,
} from "./types";
import type { TopModelEntry } from "../lib/model-settings";
import { cairnFetch } from "./http";

export function putTopModels(
  host: HostConfig,
  teamId: string,
  models: readonly TopModelEntry[],
  updatedAt: number | null,
): Promise<{ models: TopModelEntry[] | null; updatedAt: number | null }> {
  const cleanOrigin = host.url.replace(/\/+$/, "");
  return cairnFetch(host, teamTopModelsPath(teamId), {
    method: "PUT",
    headers: { Origin: cleanOrigin },
    body: { models, updatedAt },
  });
}

export interface TopModelsOrganizeJobResponse {
  jobId: string;
  status: "running" | "completed" | "failed";
  trigger: "manual" | "periodic";
  startedAt: number;
  finishedAt?: number;
  count?: number;
  models?: TopModelEntry[];
  updatedAt?: number | null;
  previousModels?: TopModelEntry[];
  unverifiedCount?: number;
  cacheHits?: number;
  webLookups?: number;
  skippedUnchanged?: boolean;
  error?: string;
  code?: string;
}

export interface TopModelsSettingsResponse {
  models: TopModelEntry[] | null;
  updatedAt: number | null;
  autoOrganize?: boolean;
  lastOrganizedAt?: number | null;
  activeOrganizeJob?: TopModelsOrganizeJobResponse | null;
}

export function organizeTopModels(
  host: HostConfig,
  teamId: string,
  opts: { locale?: string; updatedAt?: number | null } = {},
): Promise<TopModelsOrganizeJobResponse> {
  const cleanOrigin = host.url.replace(/\/+$/, "");
  return cairnFetch(host, teamTopModelsOrganizePath(teamId), {
    method: "POST",
    headers: { Origin: cleanOrigin },
    body: {
      ...(opts.locale ? { locale: opts.locale } : {}),
      ...(opts.updatedAt !== undefined ? { updatedAt: opts.updatedAt } : {}),
    },
  });
}

export function fetchTopModelsOrganizeStatus(
  host: HostConfig,
  teamId: string,
): Promise<{ job: TopModelsOrganizeJobResponse | null }> {
  return cairnFetch(host, teamTopModelsOrganizeStatusPath(teamId));
}

export function patchTopModelsSettings(
  host: HostConfig,
  teamId: string,
  patch: { autoOrganize: boolean },
): Promise<TopModelsSettingsResponse> {
  const cleanOrigin = host.url.replace(/\/+$/, "");
  return cairnFetch(host, teamTopModelsSettingsPath(teamId), {
    method: "PATCH",
    headers: { Origin: cleanOrigin },
    body: patch,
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
  machineAccountsPath(teamId, hostId);

export function fetchHostAccounts(
  host: HostConfig,
  teamId: string,
  hostId: string,
): Promise<Record<string, MachineVendorAccounts> | null> {
  return cairnFetch<{ accounts?: Record<string, MachineVendorAccounts> | null }>(host, accountsPath(teamId, hostId)).then((body) => body.accounts ?? null);
}

export function refreshAccountLogins(
  host: HostConfig,
  teamId: string,
): Promise<{ asked: number }> {
  return cairnFetch<{ asked: number }>(host, accountLoginsRefreshPath(teamId), {
    method: "POST",
  });
}

export function startAccountLogin(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  options: { mode?: "import" | "replace" | "web_quota"; accountId?: string; label?: string } = {},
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
  return cairnFetch(host, teamProviderOrderPath(teamId), {
    method: "PUT",
    body: { order: [...order] },
  });
}

export function checkRuntimeUpdates(
  host: HostConfig,
  teamId: string,
  options: { machineId?: string; runtime?: string } = {},
): Promise<{ ok: boolean; machines: string[] }> {
  return cairnFetch(host, teamProviderRuntimesCheckUpdatesPath(teamId), {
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
    teamProviderRuntimeUpdatePath(teamId, runtime),
    { method: "POST", body: machineId ? { machineId } : {} },
  );
}

export function putTeamHarnessVersions(
  host: HostConfig,
  teamId: string,
  desired: Record<string, { version: string; updatedAt?: number }>,
): Promise<{
  desiredHarnessVersions: Record<string, { version: string; updatedAt?: number }>;
  pushedMachines: string[];
}> {
  return cairnFetch(host, teamHarnessVersionsPath(teamId), {
    method: "PUT",
    body: desired,
  });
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
    teamProviderTestPath(teamId, providerId),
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
    teamSubscriptionModelTestPath(teamId, vendor),
    { method: "POST", body: { model } },
  );
}

export function updateTopModels(
  host: HostConfig,
  teamId: string,
  models: TopModelEntry[],
): Promise<unknown> {
  return cairnFetch(host, teamTopModelsPath(teamId), {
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
  authHeader?: boolean;
  apiKey?: string | null;
  models?: { id: string; name: string }[];
}

export function createCairnProvider(
  host: HostConfig,
  teamId: string,
  body: CreateProviderInput,
): Promise<unknown> {
  return cairnFetch(host, teamProvidersPath(teamId), {
    method: "POST",
    body,
  });
}

export function batchImportCairnProviders(
  host: HostConfig,
  teamId: string,
  body: BatchImportApiKeysRequest,
): Promise<BatchImportApiKeysResponse> {
  return cairnFetch(host, providerBatchImportPath(teamId), {
    method: "POST",
    body,
  });
}

export function updateCairnProvider(
  host: HostConfig,
  teamId: string,
  id: string,
  body: Partial<CreateProviderInput>,
): Promise<unknown> {
  return cairnFetch(host, teamProviderPath(teamId, id), {
    method: "PATCH",
    body,
  });
}

export function deleteCairnProvider(
  host: HostConfig,
  teamId: string,
  id: string,
): Promise<unknown> {
  return cairnFetch(host, teamProviderPath(teamId, id), {
    method: "DELETE",
  });
}

export function setHostAccountRoutingMode(
  host: HostConfig,
  teamId: string,
  machineId: string,
  vendor: string,
  routingMode: AccountRoutingMode,
): Promise<{ ok: true; routingMode: AccountRoutingMode }> {
  return cairnFetch(
    host,
    accountRoutingModePath(teamId, machineId, vendor),
    { method: "PUT", body: { routingMode } },
  );
}

export function fetchCompactionSummary(
  host: HostConfig,
  teamId: string,
  threadId: string,
  markerId: string,
): Promise<CompactionSummaryResponse> {
  return cairnFetch(
    host,
    chiefCompactionSummaryPath(teamId, threadId, markerId),
  );
}

export function patchTeam(
  host: HostConfig,
  teamId: string,
  patch: { automaticAccountSwitching: boolean },
): Promise<CairnTeam> {
  return cairnFetch(host, teamPath(teamId), { method: "PATCH", body: patch });
}

export type LocalServerKind = "ollama" | "openai";

export type LocalProbe =
  | { status: "found"; models: string[]; embeddings: number }
  | { status: "empty" | "timeout" | "unreachable" | "needsKey" | "unexpected" | "badAddress" };

const LOCAL_PROBE_TIMEOUT_MS = 4000;
const EMBEDDING_MODEL = /embed/i;

export function localServerRoot(address: string): string | null {
  const typed = address.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(typed) ? typed : `http://${typed}`);
    return `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
  } catch {
    return null;
  }
}

function modelNames(kind: LocalServerKind, body: unknown): string[] | null {
  const listed = body as { models?: { name?: string }[] | null; data?: { id?: string }[] | null } | null;
  if (kind === "ollama") return Array.isArray(listed?.models) ? listed.models.map((m) => m.name ?? "").filter(Boolean) : null;
  return Array.isArray(listed?.data) ? listed.data.map((m) => m.id ?? "").filter(Boolean) : null;
}

export async function probeLocalModels(kind: LocalServerKind, address: string, apiKey: string): Promise<LocalProbe> {
  const root = localServerRoot(address);
  if (!root) return { status: "badAddress" };
  const signal = AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${root}${kind === "ollama" ? "/api/tags" : "/v1/models"}`, {
      signal,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if (res.status === 401 || res.status === 403) return { status: "needsKey" };
    const names = res.ok ? modelNames(kind, await res.json().catch(() => null)) : null;
    if (signal.aborted) return { status: "timeout" };
    if (!names) return { status: "unexpected" };
    const models = names.filter((name) => !EMBEDDING_MODEL.test(name));
    return models.length > 0 ? { status: "found", models, embeddings: names.length - models.length } : { status: "empty" };
  } catch {
    return { status: signal.aborted ? "timeout" : "unreachable" };
  }
}

export type EnsureFreshQuotaTrigger =
  | "panel_open"
  | "workbench_visible"
  | "tray_open"
  | "manual_refresh";

export function ensureFreshMachineQuota(
  host: HostConfig,
  teamId: string,
  input: { trigger: EnsureFreshQuotaTrigger; machineIds?: string[] },
): Promise<{ ok: true; dispatched: number; machineIds: string[] }> {
  return cairnFetch(host, accountQuotaEnsureFreshPath(teamId), { method: "POST", body: input });
}

export function redeemLimitReset(
  host: HostConfig,
  teamId: string,
  machineId: string,
  vendor: string,
  accountId: string,
  input: { idempotencyKey: string; resetId?: string },
): Promise<unknown> {
  return cairnFetch(host, accountLimitResetPath(teamId, machineId, vendor, accountId), {
    method: "POST",
    body: input,
  });
}


