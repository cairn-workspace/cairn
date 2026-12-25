import type { AutomationActivityResponse, TriggerSyncResult } from "../lib/automation-ledger";
import { run } from "process";
import type {
  CairnSchedule,
  ConnectAppInput,
  ConnectAppResult,
  CreateScheduleInput,
  HostConfig,
} from "./types";
import { t } from "../i18n";
import { cairnFetch } from "./http";

export async function fetchSettingsSectionData(
  host: HostConfig,
  teamId: string,
  section: "apps" | "secrets" | "remote" | "im",
): Promise<unknown> {
  if (section === "apps") {
    return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/mcp-connectors`);
  }
  if (section === "secrets") {
    return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/secrets`);
  }
  if (section === "im") {
    const base = `/api/teams/${encodeURIComponent(teamId)}/im`;
    const [connections, requests] = await Promise.all([
      cairnFetch<{ connections?: unknown[] }>(host, `${base}/connections`),
      cairnFetch<{ requests?: unknown[] }>(host, `${base}/pairing-requests`),
    ]);
    return { connections: connections.connections ?? [], requests: requests.requests ?? [] };
  }
  const [routes, devices] = await Promise.all([
    cairnFetch(host, "/api/remote/routes").catch((e) => ({ error: String(e) })),
    cairnFetch(host, "/api/remote/devices").catch((e) => ({ error: String(e) })),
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
  return cairnFetch(host, `/api/schedules?team=${encodeURIComponent(teamId)}`);
}

export function createSchedule(host: HostConfig, body: CreateScheduleInput): Promise<CairnSchedule> {
  return cairnFetch(host, "/api/schedules", { method: "POST", body });
}

export function updateSchedule(
  host: HostConfig,
  id: string,
  body: Omit<CreateScheduleInput, "chiefThreadId"> & { chiefThreadId?: string; todoId?: string },
): Promise<CairnSchedule> {
  return cairnFetch(host, `/api/schedules/${encodeURIComponent(id)}`, { method: "PUT", body });
}

export function setScheduleEnabled(host: HostConfig, id: string, enabled: boolean): Promise<CairnSchedule> {
  return cairnFetch(host, `/api/schedules/${encodeURIComponent(id)}`, { method: "PATCH", body: { enabled } });
}

export function deleteSchedule(host: HostConfig, id: string): Promise<unknown> {
  return cairnFetch(host, `/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function runSchedule(host: HostConfig, id: string): Promise<unknown> {
  return cairnFetch(host, `/api/schedules/${encodeURIComponent(id)}/run`, { method: "POST", body: {} });
}

export function fetchAutomationActivity(
  host: HostConfig,
  opts?: { projectId?: string; status?: string; limit?: number },
): Promise<AutomationActivityResponse> {
  const qs = new URLSearchParams();
  if (opts?.projectId) qs.set("projectId", opts.projectId);
  if (opts?.status) qs.set("status", opts.status);
  if (opts?.limit) qs.set("limit", String(opts.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return cairnFetch(host, `/api/schedules/activity${suffix}`);
}

export function syncProjectTriggers(host: HostConfig, projectId: string): Promise<TriggerSyncResult> {
  return cairnFetch(host, `/api/projects/${encodeURIComponent(projectId)}/triggers/sync`, {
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
  const base = `/api/teams/${encodeURIComponent(teamId)}/mcp-connectors`;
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
    `/api/teams/${encodeURIComponent(teamId)}/mcp-connectors/github/device/${encodeURIComponent(attemptId)}`,
    { method: "POST", body: {} },
  );
}

export function saveComposioKey(host: HostConfig, teamId: string, apiKey: string): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/mcp-connectors/composio/key`, {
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
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/secrets`, { method: "POST", body });
}

export function updateSecretValue(host: HostConfig, teamId: string, id: string, value: string): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/secrets/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { value },
  });
}

export function deleteSecret(host: HostConfig, teamId: string, id: string): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/secrets/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function connectSlack(host: HostConfig, teamId: string, body: { appToken: string; botToken: string }): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/im/slack`, { method: "POST", body });
}

export function startWechatLogin(host: HostConfig, teamId: string): Promise<{ loginId: string; qr?: string; expiresAt: number }> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/im/wechat/login`, { method: "POST" });
}

export function pollWechatLogin(
  host: HostConfig,
  teamId: string,
  loginId: string,
): Promise<{ status: "pending" | "expired" | "done" }> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/im/wechat/login/${encodeURIComponent(loginId)}`);
}

export function deleteImConnection(host: HostConfig, teamId: string, id: string): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/im/connections/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function reconnectIm(host: HostConfig, teamId: string, id: string): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/im/connections/${encodeURIComponent(id)}/reconnect`, {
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
    `/api/teams/${encodeURIComponent(teamId)}/im/pairing-requests/${encodeURIComponent(id)}/${decision}`,
    { method: "POST" },
  );
}

export function fetchGlobalInstructions(host: HostConfig, teamId: string): Promise<{ content: string | null; conflicts?: unknown[] }> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/global-instructions`);
}

export function saveGlobalInstructions(host: HostConfig, teamId: string, content: string): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/global-instructions`, { method: "PUT", body: { content } });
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
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/mcp-connectors`, {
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

export function deleteConnector(host: HostConfig, teamId: string, connectorId: string): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/mcp-connectors/${encodeURIComponent(connectorId)}`,
    { method: "DELETE" },
  );
}

export function deleteSkill(host: HostConfig, teamId: string, skillId: string): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/skills/${encodeURIComponent(skillId)}`, {
    method: "DELETE",
  });
}

export function setSkillEnabled(host: HostConfig, teamId: string, skillId: string, enabled: boolean): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/skills/${encodeURIComponent(skillId)}/state`, {
    method: "PATCH",
    body: { enabled },
  });
}

export function importSkill(host: HostConfig, teamId: string, source: { url: string } | { localPath: string }): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/skills/import`, { method: "POST", body: source });
}

export async function fetchSkillText(host: HostConfig, teamId: string, skillId: string): Promise<string> {
  const reply = await cairnFetch<{ content: string }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/skills/${encodeURIComponent(skillId)}/file`,
  );
  return reply.content;
}

export async function reconnectApp(host: HostConfig, teamId: string, connectorId: string): Promise<string> {
  const reply = await cairnFetch<{ authorizationUrl: string }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/mcp-connectors/oauth/start`,
    { method: "POST", body: { kind: "reconnect", connectorId } },
  );
  return reply.authorizationUrl;
}

export type AgentToolGroupId =
  | "read-settings"
  | "switch-runtime"
  | "workspace-ops"
  | "confirm-actions";

export type AgentPolicyRisk = "low" | "confirm" | "forbid";

export interface AgentToolsPolicySummary {
  groupCounts: Record<AgentToolGroupId, number>;
  riskCounts: Record<AgentPolicyRisk, number>;
  blockedOps: string[];
}

export interface AgentToolsSettings {
  groups: Record<AgentToolGroupId, boolean>;
  policySummary: AgentToolsPolicySummary;
}

export interface AgentToolsUpdateBody {
  groups: Partial<Record<AgentToolGroupId, boolean>>;
}

export function fetchAgentToolsSettings(host: HostConfig, teamId: string): Promise<AgentToolsSettings> {
  return cairnFetch<AgentToolsSettings>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/settings/agent-tools`,
  );
}

export function patchAgentToolsSettings(
  host: HostConfig,
  teamId: string,
  body: AgentToolsUpdateBody,
): Promise<AgentToolsSettings> {
  return cairnFetch<AgentToolsSettings>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/settings/agent-tools`,
    { method: "PATCH", body },
  );
}

