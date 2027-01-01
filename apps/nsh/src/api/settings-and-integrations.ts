import {
  projectTriggersSyncPath,
  remoteDevicesPath,
  remoteRoutesPath,
  schedulePath,
  scheduleRunPath,
  schedulesActivityPath,
  schedulesPath,
  teamGlobalInstructionsPath,
  teamImConnectionPath,
  teamImConnectionReconnectPath,
  teamImPairingRequestDecisionPath,
  teamImPath,
  teamImSlackPath,
  teamImWechatLoginPath,
  teamMcpComposioKeyPath,
  teamMcpConnectorPath,
  teamGithubConnectionPath,
  teamMcpConnectorsPath,
  teamMcpGithubDevicePath,
  teamMcpOauthStartPath,
  teamSecretPath,
  teamSecretsPath,
  teamSkillFilePath,
  teamSkillPath,
  teamSkillsImportPath,
  teamSkillStatePath,
} from "../../../../packages/shared/src/protocol/client-api/index";
import type { AutomationActivityResponse, TriggerSyncResult } from "../lib/automation-ledger";
import { run } from "process";
import type {
  CairnArchivedSkill,
  CairnSchedule,
  ConnectAppInput,
  ConnectAppResult,
  CreateScheduleInput,
  HostConfig,
} from "./types";
import { t } from "../i18n";
import { cairnFetch, nshApiClient } from "./http";

export interface GithubConnectionPayload {
  connected: boolean;
  login?: string | null;
  missingPermissions?: string[];
  updatePermissionsUrl?: string;
}

export function fetchGithubConnectionStatus(
  host: HostConfig,
  teamId: string,
  opts?: { refresh?: boolean },
): Promise<GithubConnectionPayload> {
  return cairnFetch<GithubConnectionPayload>(host, teamGithubConnectionPath(teamId, opts));
}

export async function fetchSettingsSectionData(
  host: HostConfig,
  teamId: string,
  section: "apps" | "secrets" | "remote" | "im",
  opts?: { refreshGithubPermissions?: boolean },
): Promise<unknown> {
  if (section === "apps") {
    const [connectorsData, githubConnection] = await Promise.all([
      cairnFetch(host, teamMcpConnectorsPath(teamId)),
      fetchGithubConnectionStatus(host, teamId, { refresh: opts?.refreshGithubPermissions }).catch(() => null),
    ]);
    if (githubConnection === null) return connectorsData;
    if (Array.isArray(connectorsData)) {
      return { connectors: connectorsData, githubConnection };
    }
    if (connectorsData && typeof connectorsData === "object") {
      return { ...(connectorsData as Record<string, unknown>), githubConnection };
    }
    return connectorsData;
  }
  if (section === "secrets") {
    return cairnFetch(host, teamSecretsPath(teamId));
  }
  if (section === "im") {
    const base = teamImPath(teamId);
    const [connections, requests] = await Promise.all([
      cairnFetch<{ connections?: unknown[] }>(host, `${base}/connections`),
      cairnFetch<{ requests?: unknown[] }>(host, `${base}/pairing-requests`),
    ]);
    return { connections: connections.connections ?? [], requests: requests.requests ?? [] };
  }
  const [routes, devices] = await Promise.all([
    cairnFetch(host, remoteRoutesPath()).catch((e) => ({ error: String(e) })),
    cairnFetch(host, remoteDevicesPath()).catch((e) => ({ error: String(e) })),
  ]);
  return { routes, devices };
}

const composioSnapshotCache = new Map<string, unknown[]>();

export async function fetchComposioToolkits(
  host: HostConfig,
): Promise<unknown[] | null> {
  const base = host.url.replace(/\/+$/, "");
  const cached = composioSnapshotCache.get(base);
  if (cached) return cached;
  try {
    const res = await fetch(`${base}/data/composio/toolkits.json`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    const list = Array.isArray(data)
      ? data
      : data && typeof data === "object" && Array.isArray((data as { toolkits?: unknown }).toolkits)
        ? (data as { toolkits: unknown[] }).toolkits
        : null;
    if (!list || list.length === 0) return null;
    composioSnapshotCache.set(base, list);
    return list;
  } catch {
    return null;
  }
}

export function fetchSchedules(host: HostConfig, teamId: string): Promise<CairnSchedule[]> {
  return cairnFetch(host, schedulesPath(teamId));
}

export function createSchedule(host: HostConfig, body: CreateScheduleInput): Promise<CairnSchedule> {
  return cairnFetch(host, schedulesPath(), { method: "POST", body });
}

export function updateSchedule(
  host: HostConfig,
  id: string,
  body: Omit<CreateScheduleInput, "chiefThreadId"> & { chiefThreadId?: string; todoId?: string },
): Promise<CairnSchedule> {
  return cairnFetch(host, schedulePath(id), { method: "PUT", body });
}

export function setScheduleEnabled(host: HostConfig, id: string, enabled: boolean): Promise<CairnSchedule> {
  return cairnFetch(host, schedulePath(id), { method: "PATCH", body: { enabled } });
}

export function deleteSchedule(host: HostConfig, id: string): Promise<unknown> {
  return cairnFetch(host, schedulePath(id), { method: "DELETE" });
}

export function runSchedule(host: HostConfig, id: string): Promise<unknown> {
  return cairnFetch(host, scheduleRunPath(id), { method: "POST", body: {} });
}

export function fetchAutomationActivity(
  host: HostConfig,
  opts?: { projectId?: string; status?: string; limit?: number },
): Promise<AutomationActivityResponse> {
  return cairnFetch(host, schedulesActivityPath(opts));
}

export function syncProjectTriggers(host: HostConfig, projectId: string): Promise<TriggerSyncResult> {
  return cairnFetch(host, projectTriggersSyncPath(projectId), {
    method: "POST",
    body: {},
  });
}

export async function sendWebhookTest(
  webhookUrl: string,
  payload: Record<string, unknown> = { event: "cairn.test", sentAt: Date.now() },
): Promise<{ ok: boolean; status: number; body: string }> {
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 200) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

export async function connectApp(host: HostConfig, teamId: string, app: ConnectAppInput): Promise<ConnectAppResult> {
  const base = teamMcpConnectorsPath(teamId);
  const slug = app.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  if (app.source === "composio") {
    const { configured } = await cairnFetch<{ configured: boolean }>(host, `${base}/composio`);
    if (!configured) return { status: "needs-composio-key" };
    const reply = await cairnFetch<{ status: string; authorizationUrl?: string }>(host, `${base}/composio/connect`, {
      method: "POST",
      body: { slug: app.id, label: app.name.slice(0, 80) },
    });
    return reply.authorizationUrl ? { status: "authorize", url: reply.authorizationUrl } : { status: "connected" };
  }
  if (app.source === "native" && app.id === "github") {
    const github = await cairnFetch<{ available: boolean; connectionReady: boolean }>(host, `${base}/github`);
    if (github.connectionReady) {
      await cairnFetch(host, `${base}/github/bind`, { method: "POST", body: {} });
      return { status: "connected" };
    }
    if (!github.available) throw new Error(t("apiSettings.githubAppNotConfigured"));
    const device = await cairnFetch<{ attemptId: string; userCode: string; verificationUri: string }>(
      host,
      `${base}/github/device`,
      { method: "POST", body: {} },
    );
    return { status: "authorize", url: device.verificationUri, code: device.userCode, attemptId: device.attemptId };
  }
  const target =
    app.source === "native"
      ? { kind: "catalog", catalogId: app.id, slug }
      : { kind: "custom", slug, label: app.name.slice(0, 80), url: app.url };
  if (app.auth === "none") {
    await cairnFetch(host, base, { method: "POST", body: target });
    return { status: "connected" };
  }
  const reply = await cairnFetch<{ authorizationUrl: string }>(host, `${base}/oauth/start`, { method: "POST", body: target });
  return { status: "authorize", url: reply.authorizationUrl };
}

export function pollGithubDevice(host: HostConfig, teamId: string, attemptId: string): Promise<{ status: string }> {
  return cairnFetch(
    host,
    teamMcpGithubDevicePath(teamId, attemptId),
    { method: "POST", body: {} },
  );
}

export function saveComposioKey(host: HostConfig, teamId: string, apiKey: string): Promise<unknown> {
  return cairnFetch(host, teamMcpComposioKeyPath(teamId), {
    method: "PUT",
    body: { apiKey },
  });
}

export interface SecretInput {
  name: string;
  value: string;
  description?: string;
  delivery: "plaintext" | "http";
  http?: { origin: string; header: string; template: string };
}

export function createSecret(host: HostConfig, teamId: string, body: SecretInput): Promise<unknown> {
  return cairnFetch(host, teamSecretsPath(teamId), { method: "POST", body });
}

export function updateSecretValue(host: HostConfig, teamId: string, id: string, value: string): Promise<unknown> {
  return cairnFetch(host, teamSecretPath(teamId, id), {
    method: "PATCH",
    body: { value },
  });
}

export function deleteSecret(host: HostConfig, teamId: string, id: string): Promise<unknown> {
  return cairnFetch(host, teamSecretPath(teamId, id), { method: "DELETE" });
}

export function connectSlack(host: HostConfig, teamId: string, body: { appToken: string; botToken: string }): Promise<unknown> {
  return cairnFetch(host, teamImSlackPath(teamId), { method: "POST", body });
}

export function startWechatLogin(host: HostConfig, teamId: string): Promise<{ loginId: string; qr?: string; expiresAt: number }> {
  return cairnFetch(host, teamImWechatLoginPath(teamId), { method: "POST" });
}

export function pollWechatLogin(
  host: HostConfig,
  teamId: string,
  loginId: string,
): Promise<{ status: "pending" | "expired" | "done" }> {
  return cairnFetch(host, teamImWechatLoginPath(teamId, loginId));
}

export function deleteImConnection(host: HostConfig, teamId: string, id: string): Promise<unknown> {
  return cairnFetch(host, teamImConnectionPath(teamId, id), {
    method: "DELETE",
  });
}

export function reconnectIm(host: HostConfig, teamId: string, id: string): Promise<unknown> {
  return cairnFetch(host, teamImConnectionReconnectPath(teamId, id), {
    method: "POST",
  });
}

export function decideImRequest(
  host: HostConfig,
  teamId: string,
  id: string,
  decision: "approve" | "reject",
): Promise<unknown> {
  return cairnFetch(
    host,
    teamImPairingRequestDecisionPath(teamId, id, decision),
    { method: "POST" },
  );
}

export function fetchGlobalInstructions(host: HostConfig, teamId: string): Promise<{ content: string | null; conflicts?: unknown[] }> {
  return cairnFetch(host, teamGlobalInstructionsPath(teamId));
}

export function saveGlobalInstructions(host: HostConfig, teamId: string, content: string): Promise<unknown> {
  return cairnFetch(host, teamGlobalInstructionsPath(teamId), { method: "PUT", body: { content } });
}

export interface CreateStdioMcpInput {
  slug: string;
  label: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function createStdioMcpConnector(
  host: HostConfig,
  teamId: string,
  body: CreateStdioMcpInput,
): Promise<unknown> {
  return cairnFetch(host, teamMcpConnectorsPath(teamId), {
    method: "POST",
    body: {
      kind: "stdio",
      slug: body.slug,
      label: body.label,
      command: body.command,
      args: body.args,
      ...(body.env && Object.keys(body.env).length > 0 ? { env: body.env } : {}),
    },
  });
}

export function updateConnector(
  host: HostConfig,
  teamId: string,
  connectorId: string,
  body: { label: string },
): Promise<unknown> {
  return cairnFetch(host, teamMcpConnectorPath(teamId, connectorId), {
    method: "PATCH",
    body,
  });
}

export function deleteConnector(host: HostConfig, teamId: string, connectorId: string): Promise<unknown> {
  return cairnFetch(
    host,
    teamMcpConnectorPath(teamId, connectorId),
    { method: "DELETE" },
  );
}

export function deleteSkill(host: HostConfig, teamId: string, skillId: string): Promise<unknown> {
  return cairnFetch(host, teamSkillPath(teamId, skillId), {
    method: "DELETE",
  });
}

export function setSkillEnabled(host: HostConfig, teamId: string, skillId: string, enabled: boolean): Promise<unknown> {
  return cairnFetch(host, teamSkillStatePath(teamId, skillId), {
    method: "PATCH",
    body: { enabled },
  });
}

export function importSkill(host: HostConfig, teamId: string, source: { url: string } | { localPath: string }): Promise<unknown> {
  return cairnFetch(host, teamSkillsImportPath(teamId), { method: "POST", body: source });
}

export async function fetchSkillText(host: HostConfig, teamId: string, skillId: string): Promise<string> {
  const reply = await cairnFetch<{ content: string }>(
    host,
    teamSkillFilePath(teamId, skillId),
  );
  return reply.content;
}

export const fetchArchivedSkills = (host: HostConfig, teamId: string): Promise<CairnArchivedSkill[]> =>
  nshApiClient(host).skills.archived<CairnArchivedSkill[]>(teamId);

export const restoreArchivedSkill = (host: HostConfig, teamId: string, skillId: string): Promise<unknown> =>
  nshApiClient(host).skills.restore(teamId, skillId);

export async function reconnectApp(host: HostConfig, teamId: string, connectorId: string): Promise<string> {
  const reply = await cairnFetch<{ authorizationUrl: string }>(
    host,
    teamMcpOauthStartPath(teamId),
    { method: "POST", body: { kind: "reconnect", connectorId } },
  );
  return reply.authorizationUrl;
}

