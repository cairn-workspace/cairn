import type { QuestionAnswer } from "../lib/pending-question";
import { readFile } from "fs/promises";
import { openUrl } from "nsh";
import { homedir } from "os";
import { run } from "process";
import { connect as wsConnect, type WebSocketConnection } from "websocket";
import {
  type ComposerDraftSnapshot,
  parseComposerDraftSnapshot,
} from "../lib/composer-drafts";
import type {
  AccountLoginStatus,
  PendingMachineEnrollment,
  MachineVendorAccounts,
  CairnArtifact,
  CairnBootstrap,
  CairnContextUsage,
  CairnConversationModel,
  CairnMachine,
  CairnMemory,
  CairnMessage,
  CairnOarSession,
  CairnSchedule,
  ComputerRecord,
  ComputerScreenResponse,
  ConnectAppInput,
  ConnectAppResult,
  ConversationUsageResponse,
  CairnProjectBranchesResponse,
  CreateScheduleInput,
  CreateProjectInput,
  PatchProjectInput,
  DailyUsageResponse,
  HostConfig,
  OarHandoffResponse,
  OarHandoffTarget,
  OarStreamRecord,
  ProjectBranchesResponse,
  PtyTokenResponse,
} from "./types";

interface RawHostFile {
  hosts?: {
    activeId?: string;
    remotes?: { id?: string; name?: string; url?: string; environmentId?: string }[];
    deviceTokens?: Record<string, string>;
    envDeviceTokens?: Record<string, string>;
  };
}

export async function loadLocalHostConfig(): Promise<HostConfig | null> {
  try {
    const home = homedir();
    const cfgPath = `${home}/Library/Application Support/com.xiechimon.cairn/cairn-host.json`;
    const raw = await readFile(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as RawHostFile;
    const hosts = parsed.hosts;
    const remotes = hosts?.remotes ?? [];
    const active = remotes.find((r) => r.id === hosts?.activeId) ?? remotes[0];
    if (!active?.url) return null;
    const cleanUrl = active.url.replace(/\/+$/, "");
    const token =
      hosts?.deviceTokens?.[cleanUrl] ??
      hosts?.deviceTokens?.[active.url] ??
      (active.environmentId ? hosts?.envDeviceTokens?.[active.environmentId] : "") ??
      "";
    if (!token) return null;
    return {
      id: active.id ?? cleanUrl,
      name: active.name ?? cleanUrl,
      url: cleanUrl,
      token,
      source: "local-config",
    };
  } catch {
    return null;
  }
}

export async function cairnFetch<T>(
  host: HostConfig,
  path: string,
  init?: { method?: string; body?: unknown; headers?: Record<string, string> },
): Promise<T> {
  const url = `${host.url.replace(/\/+$/, "")}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${host.token}`,
    Accept: "application/json",
    ...init?.headers,
  };
  const bodyStr = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
  if (bodyStr !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(url, {
    method: init?.method ?? "GET",
    headers,
    body: bodyStr,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const summary = errText ? errText.slice(0, 180) : res.statusText;
    throw new Error(`HTTP ${res.status}: ${summary}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function fetchBootstrap(host: HostConfig): Promise<CairnBootstrap> {
  return cairnFetch<CairnBootstrap>(host, "/api/bootstrap");
}

export async function fetchMessages(
  host: HostConfig,
  conversationId: string,
  limit = 40,
): Promise<{ messages: CairnMessage[]; activeRun?: unknown }> {
  const data = await cairnFetch<{ messages?: CairnMessage[]; activeRun?: unknown }>(
    host,
    `/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=${limit}`,
  );
  return {
    messages: Array.isArray(data.messages) ? data.messages : [],
    activeRun: data.activeRun,
  };
}

export function newClientMessageId(): string {
  return `nsh-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function retryFailedTurns(host: HostConfig, teamId: string, threadId: string): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/retry`,
    { method: "POST" },
  );
}

export function sendConversationMessage(
  host: HostConfig,
  conversationId: string,
  message: { content: string; clientMessageId: string; projectId?: string | null },
): Promise<unknown> {
  const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return cairnFetch(host, `/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
    method: "POST",
    body: {
      content: message.content,
      clientMessageId: message.clientMessageId,
      ...(message.projectId ? { projectId: message.projectId } : {}),
      ...(tz ? { tz } : {}),
    },
  });
}


export function stopChiefThread(host: HostConfig, teamId: string, threadId: string): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/stop`,
    { method: "POST", body: {} },
  );
}

export function retryChiefThread(host: HostConfig, teamId: string, threadId: string): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/retry`,
    { method: "POST", body: {} },
  );
}

export function ensureProjectChannel(
  host: HostConfig,
  teamId: string,
  projectId: string,
): Promise<{ threadId?: string; id?: string }> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/channels/${encodeURIComponent(projectId)}`,
    { method: "POST", body: {} },
  );
}

export function answerChiefQuestion(
  host: HostConfig,
  teamId: string,
  threadId: string,
  requestId: string,
  answers: readonly QuestionAnswer[],
): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/questions/${encodeURIComponent(requestId)}/answer`,
    { method: "POST", body: { answers } },
  );
}

export function cancelChiefQuestion(host: HostConfig, teamId: string, threadId: string, requestId: string): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/questions/${encodeURIComponent(requestId)}/cancel`,
    { method: "POST", body: {} },
  );
}


export async function fetchOarRecords(
  host: HostConfig,
  sessionId: string,
  limit?: number,
  beforeSeq?: number,
): Promise<{ records: OarStreamRecord[]; nativeAgents: string[][]; latestGlobalSeq: number }> {
  const data = await cairnFetch<{
    records?: OarStreamRecord[];
    summary?: { subagentPaths?: string[][] };
    latestGlobalSeq?: number;
  }>(host, `/api/oar/sessions/${encodeURIComponent(sessionId)}/records?viewKind=worker${limit ? `&limit=${limit}` : ""}${beforeSeq ? `&beforeSeq=${beforeSeq}` : ""}`);
  return {
    nativeAgents: Array.isArray(data.summary?.subagentPaths)
      ? data.summary.subagentPaths.filter(
          (p) => Array.isArray(p) && p.every((x) => typeof x === "string"),
        )
      : [],
    records: Array.isArray(data.records) ? data.records : [],
    latestGlobalSeq: typeof data.latestGlobalSeq === "number" ? data.latestGlobalSeq : 0,
  };
}

export function sendOarInput(
  host: HostConfig,
  sessionId: string,
  text: string,
  clientMessageId: string,
): Promise<unknown> {
  return cairnFetch(host, `/api/oar/sessions/${encodeURIComponent(sessionId)}/input`, {
    method: "POST",
    body: { text, clientMessageId },
  });
}

export function stopOarSession(host: HostConfig, sessionId: string): Promise<unknown> {
  return cairnFetch(host, `/api/oar/sessions/${encodeURIComponent(sessionId)}/stop`, {
    method: "POST",
    body: {},
  });
}

export function shipOarSession(host: HostConfig, sessionId: string): Promise<unknown> {
  return cairnFetch(host, `/api/oar/sessions/${encodeURIComponent(sessionId)}/ship`, {
    method: "POST",
    body: {},
  });
}

export async function fetchOarHandoffTargets(
  host: HostConfig,
  sessionId: string,
): Promise<OarHandoffTarget[]> {
  const data = await cairnFetch<{ targets?: OarHandoffTarget[] }>(
    host,
    `/api/oar/sessions/${encodeURIComponent(sessionId)}/handoff-targets`,
  );
  return Array.isArray(data?.targets) ? data.targets : [];
}

export function handoffOarSession(
  host: HostConfig,
  sessionId: string,
  body: { machineId: string; accountId?: string },
): Promise<OarHandoffResponse> {
  return cairnFetch<OarHandoffResponse>(
    host,
    `/api/oar/sessions/${encodeURIComponent(sessionId)}/handoff`,
    {
      method: "POST",
      body,
    },
  );
}

export function setOarModel(
  host: HostConfig,
  sessionId: string,
  model: { provider: string; modelId: string; thinkingLevel?: string | null } | null,
): Promise<unknown> {
  return cairnFetch(host, `/api/oar/sessions/${encodeURIComponent(sessionId)}/model`, {
    method: "PUT",
    body: {
      model: model ? { ...model, thinkingLevel: model.thinkingLevel ?? null } : null,
    },
  });
}

export async function fetchOarSession(
  host: HostConfig,
  sessionId: string,
): Promise<CairnOarSession | null> {
  const res = await cairnFetch<{ session?: CairnOarSession | null }>(
    host,
    `/api/oar/sessions/${encodeURIComponent(sessionId)}`,
  );
  return res.session ?? null;
}

export function switchOarSessionAccount(
  host: HostConfig,
  sessionId: string,
  accountId: string,
): Promise<{ ok: true; restarted: boolean; session: CairnOarSession }> {
  return cairnFetch(host, `/api/oar/sessions/${encodeURIComponent(sessionId)}/account`, {
    method: "PUT",
    body: { accountId },
  });
}


export function createProject(
  host: HostConfig,
  teamId: string,
  body: CreateProjectInput,
): Promise<{ id?: string; name?: string }> {
  const payload: Record<string, unknown> = { name: body.name };
  if (body.repoKind === "local") {
    payload.kind = "local";
    if (body.localPath) payload.localPath = body.localPath;
    if (body.localMachineId) payload.localMachineId = body.localMachineId;
  } else if (body.repoKind === "github" && body.githubRepo) {
    payload.kind = "github";
    payload.githubRepo = body.githubRepo;
  }
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/projects`, {
    method: "POST",
    body: payload,
  });
}

export function fetchProjectBranches(
  host: HostConfig,
  projectId: string,
): Promise<ProjectBranchesResponse> {
  return cairnFetch<ProjectBranchesResponse>(
    host,
    `/api/projects/${encodeURIComponent(projectId)}/branches`,
  );
}

export function patchProject(
  host: HostConfig,
  projectId: string,
  body: PatchProjectInput,
): Promise<unknown> {
  return cairnFetch(host, `/api/projects/${encodeURIComponent(projectId)}`, {
    method: "PATCH",
    body,
  });
}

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

export async function fetchProjectBranchNames(
  host: HostConfig,
  projectId: string,
): Promise<CairnProjectBranchesResponse> {
  const res = await cairnFetch<{
    defaultBranch?: string | null;
    branches?: Array<string | { name?: string }>;
  }>(host, `/api/projects/${encodeURIComponent(projectId)}/branches`);
  return {
    defaultBranch: typeof res.defaultBranch === "string" ? res.defaultBranch : null,
    branches: Array.isArray(res.branches)
      ? res.branches
          .map((b) => (typeof b === "string" ? b : typeof b?.name === "string" ? b.name : ""))
          .filter((b) => b.trim().length > 0)
      : [],
  };
}

export async function pickLocalFolder(host: HostConfig): Promise<string | null> {
  const res = await cairnFetch<{ path?: string | null }>(host, "/api/fs/pick", {
    method: "POST",
    body: {},
  });
  return typeof res.path === "string" && res.path.trim().length > 0 ? res.path : null;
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

export function deleteMachine(host: HostConfig, machineId: string): Promise<unknown> {
  return cairnFetch(host, `/api/machines/${encodeURIComponent(machineId)}`, { method: "DELETE" });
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


export interface UploadedAttachment {
  attachmentId: string;
  key: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  token: string;
}

export async function uploadAttachment(
  host: HostConfig,
  file: File,
  scope: "message" | "spec" = "message",
): Promise<UploadedAttachment> {
  const mimeType = file.type || "application/octet-stream";
  const grant = await cairnFetch<{
    uploadUrl: string;
    grant: string;
    key: string;
    attachmentId: string;
  }>(host, "/api/uploads/grant", {
    method: "POST",
    body: {
      kind: "attachment",
      fileName: file.name,
      mimeType,
      size: file.size,
      scope,
    },
  });
  const base = host.url.replace(/\/+$/, "");
  const uploadTarget = grant.uploadUrl.startsWith("http")
    ? `${grant.uploadUrl.replace(/\/+$/, "")}/upload`
    : `${base}${grant.uploadUrl.startsWith("/") ? "" : "/"}${grant.uploadUrl.replace(/\/+$/, "")}/upload`;
  const form = new FormData();
  form.set("grant", grant.grant);
  form.set("file", file, file.name);
  const upRes = await fetch(uploadTarget, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${host.token}`,
    },
    body: form,
  });
  if (!upRes.ok) {
    const body = await upRes.text().catch(() => "");
    throw new Error(`上传失败 HTTP ${upRes.status}: ${body.slice(0, 140)}`);
  }
  return {
    attachmentId: grant.attachmentId,
    key: grant.key,
    fileName: file.name,
    mimeType,
    sizeBytes: file.size,
    token: `![${file.name}](attachment:${grant.key})`,
  };
}


export async function pairWithCode(
  serverUrl: string,
  code: string,
  deviceName = "Cairn macOS (Native)",
): Promise<HostConfig> {
  const cleanUrl = serverUrl.trim().replace(/\/+$/, "");
  if (!cleanUrl) throw new Error("请输入服务器地址");
  const res = await fetch(`${cleanUrl}/api/remote/pair`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ code: code.trim(), name: deviceName }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`配对失败 HTTP ${res.status}: ${errText.slice(0, 140)}`);
  }
  const data = (await res.json()) as {
    token: string;
    deviceId?: string;
    environmentId?: string;
  };
  if (!data.token) throw new Error("服务端未返回设备令牌");
  return {
    id: data.deviceId ?? cleanUrl,
    name: cleanUrl,
    url: cleanUrl,
    token: data.token,
    source: "paired",
    deviceId: data.deviceId,
    environmentId: data.environmentId,
  };
}

export async function signInWithPassword(
  serverUrl: string,
  password: string,
  deviceName = "Cairn macOS",
): Promise<HostConfig> {
  const cleanUrl = serverUrl.trim().replace(/\/+$/, "");
  if (!cleanUrl) throw new Error("Server URL is required");
  if (!password) throw new Error("Password is required");
  const res = await fetch(`${cleanUrl}/api/auth/password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ password, deviceName: deviceName.trim() || "Cairn macOS" }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    let detail = errText.slice(0, 140);
    try {
      const parsed = JSON.parse(errText) as { error?: string };
      if (typeof parsed.error === "string" && parsed.error.length > 0) detail = parsed.error;
    } catch {
    }
    throw new Error(`Sign-in failed HTTP ${res.status}: ${detail || res.statusText}`);
  }
  const data = (await res.json()) as { token?: string; deviceId?: string };
  if (!data.token) throw new Error("Server did not return a device token");
  return {
    id: data.deviceId ?? cleanUrl,
    name: cleanUrl,
    url: cleanUrl,
    token: data.token,
    source: "paired",
    deviceId: data.deviceId,
  };
}

export async function signOutDevice(host: HostConfig): Promise<void> {
  await cairnFetch<void>(host, "/api/auth/signout?revokeDevice=1", {
    method: "POST",
    headers: { "x-cairn-browser-auth": "1" },
  });
}

export async function fetchPendingMachineEnrollments(
  host: HostConfig,
  teamId: string,
): Promise<PendingMachineEnrollment[]> {
  const data = await cairnFetch<{ enrollments?: PendingMachineEnrollment[] }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/machine-enrollments`,
  );
  return Array.isArray(data.enrollments) ? data.enrollments : [];
}

export function confirmMachineEnrollment(
  host: HostConfig,
  input: { enrollId: string } | { code: string },
): Promise<{ machine: { id: string; name?: string } }> {
  return cairnFetch<{ machine: { id: string; name?: string } }>(host, "/api/machine/enroll/confirm", {
    method: "POST",
    body: input,
  });
}

export async function rejectMachineEnrollment(
  host: HostConfig,
  teamId: string,
  enrollId: string,
): Promise<void> {
  await cairnFetch<void>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/machine-enrollments/${encodeURIComponent(enrollId)}/reject`,
    { method: "POST" },
  );
}


export async function fetchSelfMachineId(host: HostConfig, teamId: string): Promise<string | null> {
  const res = await cairnFetch<{ machineId?: string | null }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/machines/self`,
  );
  return res?.machineId ?? null;
}

export function patchMachine(
  host: HostConfig,
  machineId: string,
  body: { acceptsAutoDispatch?: boolean; name?: string; isDefault?: boolean },
): Promise<CairnMachine> {
  return cairnFetch<CairnMachine>(host, `/api/machines/${encodeURIComponent(machineId)}`, {
    method: "PATCH",
    body,
  });
}

export function openMachinePtyToken(
  host: HostConfig,
  machineId: string,
  opts?: { sessionKey?: string; cwd?: string; cols?: number; rows?: number },
): Promise<PtyTokenResponse> {
  return cairnFetch<PtyTokenResponse>(host, `/api/machines/${encodeURIComponent(machineId)}/pty-token`, {
    method: "POST",
    body: {
      sessionKey: opts?.sessionKey ?? "nsh-main",
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      ...(opts?.cols ? { cols: opts.cols } : {}),
      ...(opts?.rows ? { rows: opts.rows } : {}),
    },
  });
}

export function closeMachinePty(
  host: HostConfig,
  machineId: string,
  sessionKey: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/machines/${encodeURIComponent(machineId)}/pty/${encodeURIComponent(sessionKey)}`,
    { method: "DELETE" },
  );
}

export async function connectMachinePty(
  host: HostConfig,
  ptyInfo: PtyTokenResponse,
  handlers: {
    onData: (chunk: string) => void;
    onReady?: () => void;
    onClose?: (info: string) => void;
  },
): Promise<{
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
}> {
  const cleanOrigin = host.url.replace(/\/+$/, "");
  const wsBase = cleanOrigin.replace(/^http/i, "ws");
  const sep = ptyInfo.wsPath.includes("?") ? "&" : "?";
  const wsUrl = `${wsBase}${ptyInfo.wsPath}${sep}token=${encodeURIComponent(ptyInfo.token)}`;
  const conn = await wsConnect(wsUrl, {
    headers: {
      Origin: cleanOrigin,
      Authorization: `Bearer ${host.token}`,
    },
  });
  let closed = false;
  const decoder = new TextDecoder();

  void (async () => {
    try {
      while (!closed) {
        const frame = await conn.read();
        if (frame === null || closed) break;
        if (typeof frame === "string") {
          if (frame.startsWith("{") && frame.endsWith("}")) {
            try {
              const ev = JSON.parse(frame) as { type?: string; code?: number };
              if (ev.type === "ready") {
                handlers.onReady?.();
                continue;
              }
              if (ev.type === "exit") {
                handlers.onClose?.(`exit code=${ev.code ?? 0}`);
                break;
              }
              if (ev.type === "pong") continue;
            } catch {
            }
          }
          handlers.onData(frame);
        } else {
          handlers.onData(decoder.decode(frame, { stream: true }));
        }
      }
    } catch (err) {
      if (!closed) {
        handlers.onClose?.(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!closed) {
        closed = true;
        handlers.onClose?.("closed");
      }
    }
  })();

  return {
    write: (data: string) => {
      if (closed) return;
      void conn.write(data).catch(() => {});
    },
    resize: (cols: number, rows: number) => {
      if (closed) return;
      void conn.write(JSON.stringify({ type: "resize", cols, rows })).catch(() => {});
    },
    close: () => {
      if (closed) return;
      closed = true;
      void conn.write(JSON.stringify({ type: "close" })).catch(() => {});
      void conn.close().catch(() => {});
    },
  };
}

export function sendTodoMessage(host: HostConfig, todoId: string, content: string): Promise<unknown> {
  return cairnFetch(host, `/api/todos/${encodeURIComponent(todoId)}/messages`, {
    method: "POST",
    body: { content, clientMessageId: newClientMessageId() },
  });
}

export function archiveTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return cairnFetch(host, `/api/todos/${encodeURIComponent(todoId)}/archive`, {
    method: "POST",
    body: {},
  });
}

export function unarchiveTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return cairnFetch(host, `/api/todos/${encodeURIComponent(todoId)}/unarchive`, {
    method: "POST",
    body: {},
  });
}

export function stopAndDoneTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return cairnFetch(host, `/api/todos/${encodeURIComponent(todoId)}/stop-and-done`, {
    method: "POST",
    body: {},
  });
}

export function deleteTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return cairnFetch(host, `/api/todos/${encodeURIComponent(todoId)}`, {
    method: "DELETE",
  });
}

export async function fetchMemories(host: HostConfig, teamId: string): Promise<CairnMemory[]> {
  const data = await cairnFetch<CairnMemory[] | { memories?: CairnMemory[] }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/memories`,
  );
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.memories) ? data.memories : [];
}

export function patchMemory(
  host: HostConfig,
  teamId: string,
  memoryId: string,
  body: { title?: string; content: string },
): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/memories/${encodeURIComponent(memoryId)}`,
    { method: "PATCH", body },
  );
}

export function deleteMemory(host: HostConfig, teamId: string, memoryId: string): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/memories/${encodeURIComponent(memoryId)}`,
    { method: "DELETE" },
  );
}


export async function fetchDesignPages(
  host: HostConfig,
  scope: "todos" | "threads",
  id: string,
): Promise<CairnArtifact[]> {
  const data = await cairnFetch<{
    pages: {
      fileName: string;
      kind: string;
      current: { id: string; seq: number; attachmentId: string };
    }[];
  }>(host, `/api/${scope}/${encodeURIComponent(id)}/design`);
  return data.pages
    .filter((page) => page.kind === "page")
    .map((page) => ({
      id: page.current.id,
      fileName: page.fileName,
      attachmentId: page.current.attachmentId,
      seq: page.current.seq,
    }));
}

export async function attachmentSource(
  host: HostConfig,
  attachmentId: string,
  fallbackMime: string,
): Promise<string> {
  const preview = fallbackMime === "image/jpeg" ? "?w=960" : "";
  const res = await fetch(
    `${host.url.replace(/\/+$/, "")}/api/attachments/${encodeURIComponent(attachmentId)}${preview}`,
    { headers: { Authorization: `Bearer ${host.token}` }, redirect: "error" },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || fallbackMime;
  const bytes = Buffer.from(await res.arrayBuffer()).toString("base64");
  return `data:${mime};base64,${bytes}`;
}

async function fetchAttachment(host: HostConfig, attachmentId: string): Promise<Response> {
  const res = await fetch(
    `${host.url.replace(/\/+$/, "")}/api/attachments/${encodeURIComponent(attachmentId)}`,
    {
      headers: { Authorization: `Bearer ${host.token}` },
      redirect: "error",
    },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

export async function fetchAttachmentText(host: HostConfig, attachmentId: string): Promise<string> {
  return (await fetchAttachment(host, attachmentId)).text();
}

export async function fetchAttachmentBytes(host: HostConfig, attachmentId: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetchAttachment(host, attachmentId)).arrayBuffer());
}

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

export async function fetchRunnerInstallRoutes(host: HostConfig): Promise<{
  tailscale: { state?: string; url?: string | null } | null;
  routes: { kind: "lan" | "tailnet"; url: string }[];
}> {
  const [tailscale, routesRes] = await Promise.all([
    cairnFetch<{ state?: string; url?: string | null }>(host, "/api/remote/tailscale").catch(() => null),
    cairnFetch<{ routes?: { kind: "lan" | "tailnet"; url: string }[] }>(host, "/api/remote/routes").catch(() => null),
  ]);
  return {
    tailscale,
    routes: Array.isArray(routesRes?.routes) ? routesRes.routes : [],
  };
}

export interface TailnetPeerInfo {
  id: string;
  name: string;
  os: string;
  readiness: "ready" | "needs-ssh" | "offline" | "unsupported";
  reason?: string;
  lastSeen?: number | null;
  enrolledMachineId: string | null;
}

export interface TailnetDiscoveryResult {
  state: string;
  peers: TailnetPeerInfo[];
}

export interface LanHostInfo {
  instanceId: string;
  hostName: string;
  url: string;
}

export async function fetchTailnetPeers(host: HostConfig): Promise<TailnetDiscoveryResult> {
  const res = await cairnFetch<{ state?: string; peers?: TailnetPeerInfo[] }>(host, "/api/remote/tailnet/peers");
  return {
    state: typeof res?.state === "string" ? res.state : "unknown",
    peers: Array.isArray(res?.peers) ? res.peers : [],
  };
}

export async function startTailnetBootstrapJob(
  host: HostConfig,
  body: { peerId: string; loginUser?: string },
): Promise<{ id?: string; status?: string }> {
  return cairnFetch<{ id?: string; status?: string }>(host, "/api/remote/tailnet/jobs", {
    method: "POST",
    body,
  });
}

export async function fetchLanHosts(host: HostConfig): Promise<LanHostInfo[]> {
  const res = await cairnFetch<{ hosts?: LanHostInfo[] }>(host, "/api/remote/lan/hosts").catch(() => null);
  return Array.isArray(res?.hosts) ? res.hosts : [];
}

export function fetchDailyUsage(
  host: HostConfig,
  teamId: string,
  days = 371,
): Promise<DailyUsageResponse> {
  let tz = "UTC";
  try {
    const resolved = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved) tz = resolved;
  } catch {
  }
  return cairnFetch<DailyUsageResponse>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/usage/daily?days=${days}&tz=${encodeURIComponent(tz)}`,
  );
}

export function fetchConversationUsage(
  host: HostConfig,
  teamId: string,
): Promise<ConversationUsageResponse> {
  return cairnFetch<ConversationUsageResponse>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/usage/conversations`,
  );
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

export async function fetchComputers(host: HostConfig): Promise<ComputerRecord[]> {
  const data = await cairnFetch<{ computers?: ComputerRecord[] } | ComputerRecord[]>(
    host,
    "/api/computers",
  );
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.computers) ? data.computers : [];
}

export function openComputerScreen(
  host: HostConfig,
  teamId: string,
  computerId: string,
  kind: "view" | "control" = "view",
  leaseId?: string,
): Promise<ComputerScreenResponse> {
  return cairnFetch<ComputerScreenResponse>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/computers/${encodeURIComponent(computerId)}/screen`,
    { method: "POST", body: leaseId ? { kind, leaseId } : { kind } },
  );
}

export function acquireComputerControl(
  host: HostConfig,
  teamId: string,
  computerId: string,
): Promise<{ leaseId: string; expiresAt: number }> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/computers/${encodeURIComponent(computerId)}/control`,
    { method: "POST", body: {} },
  );
}

export function releaseComputerControl(
  host: HostConfig,
  teamId: string,
  computerId: string,
  leaseId: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/computers/${encodeURIComponent(computerId)}/control`,
    { method: "DELETE", body: { leaseId } },
  );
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

export interface MacPermissionStatus {
  checked: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  cuaInstalled: boolean;
  error?: string;
}

export async function checkMacPermissions(): Promise<MacPermissionStatus> {
  const candidates = ["/Users/ian/.local/bin/cua-driver", "cua-driver"];
  for (const bin of candidates) {
    try {
      const out = await run(bin, ["permissions", "status"], { timeoutMs: 6000 });
      const text = `${out.stdout}\n${out.stderr}`;
      const accOn = /Accessibility[^:\n]*:\s*.*on/i.test(text) || /Accessibility.*✅/i.test(text);
      const scrOn = /Screen Recording[^:\n]*:\s*.*on/i.test(text) || /Screen Recording.*✅/i.test(text);
      return {
        checked: true,
        accessibility: accOn,
        screenRecording: scrOn,
        cuaInstalled: true,
      };
    } catch {
    }
  }
  return {
    checked: true,
    accessibility: false,
    screenRecording: false,
    cuaInstalled: false,
    error: "未检测到本机 cua-driver",
  };
}

export async function openMacPermissionPane(
  pane: "accessibility" | "screen" | "notifications",
): Promise<boolean> {
  const urls: Record<typeof pane, string> = {
    accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
  };
  try {
    const res = await openUrl(urls[pane]);
    return res.opened;
  } catch {
    return false;
  }
}


export interface StreamTicketReply {
  ticket?: string;
  transport?: string;
}

export async function requestStreamTicket(host: HostConfig): Promise<StreamTicketReply | null> {
  try {
    return await cairnFetch<StreamTicketReply>(host, "/api/auth/stream-ticket", { method: "POST" });
  } catch {
    return null;
  }
}

export async function followStreamConversations(
  host: HostConfig,
  connectionId: string,
  conversationIds: string[],
  revision: number,
): Promise<boolean> {
  try {
    await cairnFetch(host, `/api/streams/${encodeURIComponent(connectionId)}/conversations`, {
      method: "PUT",
      body: { conversationIds, revision },
    });
    return true;
  } catch {
    return false;
  }
}

export function fetchThreadStatus(
  host: HostConfig,
  teamId: string,
  threadId: string,
): Promise<{ conversationModel?: CairnConversationModel | null; context?: CairnContextUsage | null }> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief?threadId=${encodeURIComponent(threadId)}`,
  );
}

export function fetchOarModel(host: HostConfig, sessionId: string): Promise<CairnConversationModel> {
  return cairnFetch(host, `/api/oar/sessions/${encodeURIComponent(sessionId)}/model`);
}

export function setThreadModel(
  host: HostConfig,
  teamId: string,
  threadId: string,
  model: { provider: string; modelId: string; thinkingLevel?: string | null } | null,
): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/model`,
    {
      method: "PUT",
      // Live server Zod schema requires thinkingLevel key (null or enum string)
      body: {
        model: model ? { ...model, thinkingLevel: model.thinkingLevel ?? null } : null,
      },
    },
  );
}

export interface TeamStreamHandlers {
  onStatus?: (connected: boolean) => void;
  onHello?: (connectionId: string) => void;
  onConversationEvent?: (conversationId: string, event: Record<string, unknown>) => void;
  onNotification?: (event: Record<string, unknown>) => void;
  onTeamEvent?: (event: Record<string, unknown>) => void;
}

export function connectTeamStream(
  host: HostConfig,
  teamId: string,
  handlers: TeamStreamHandlers,
): { close: () => void } {
  let closed = false;
  let activeConn: WebSocketConnection | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const scheduleReconnect = () => {
    if (closed) return;
    const delays = [2000, 5000, 10000];
    const delay = delays[Math.min(attempt, delays.length - 1)];
    attempt += 1;
    retryTimer = setTimeout(() => {
      void runLoop();
    }, delay);
  };

  const dispatchEvent = (ev: Record<string, unknown>) => {
    if (ev.type === "hello" && typeof ev.connectionId === "string") {
      handlers.onHello?.(ev.connectionId);
    } else if (
      ev.type === "conversation" &&
      typeof ev.conversationId === "string" &&
      ev.event &&
      typeof ev.event === "object"
    ) {
      handlers.onConversationEvent?.(ev.conversationId, ev.event as Record<string, unknown>);
    } else if (ev.type === "notification") {
      handlers.onNotification?.(ev);
    } else if (ev.type !== "ping") {
      handlers.onTeamEvent?.(ev);
    }
  };

  const runLoop = async () => {
    if (closed) return;
    try {
      const ticketReply = await requestStreamTicket(host);
      if (closed) return;
      const ticket = ticketReply?.ticket;
      if (!ticket) {
        handlers.onStatus?.(false);
        scheduleReconnect();
        return;
      }
      const cleanOrigin = host.url.replace(/\/+$/, "");
      const wsBase = cleanOrigin.replace(/^http/i, "ws");
      const url = `${wsBase}/api/teams/${encodeURIComponent(teamId)}/stream?ticket=${encodeURIComponent(ticket)}`;
      const conn = await wsConnect(url, {
        // Server team-stream-socket.ts enforces sameOrigin() on upgrade
        headers: {
          Origin: cleanOrigin,
          Authorization: `Bearer ${host.token}`,
        },
      });
      if (closed) {
        void conn.close().catch(() => {});
        return;
      }
      activeConn = conn;
      attempt = 0;
      handlers.onStatus?.(true);

      while (!closed) {
        const frame = await conn.read();
        if (frame === null || closed) break;
        if (typeof frame !== "string") continue;
        try {
          const parsed = JSON.parse(frame) as Record<string, unknown>;
          // Cairn WS wraps SSE payload inside { id, data: "<json>" }
          if (typeof parsed.data === "string" && parsed.data.trim().startsWith("{")) {
            dispatchEvent(JSON.parse(parsed.data) as Record<string, unknown>);
          } else {
            dispatchEvent(parsed);
          }
        } catch {
        }
      }
    } catch {
    } finally {
      activeConn = null;
      handlers.onStatus?.(false);
      if (!closed) scheduleReconnect();
    }
  };

  void runLoop();

  return {
    close: () => {
      closed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (activeConn) {
        const c = activeConn;
        activeConn = null;
        void c.close().catch(() => {});
      }
    },
  };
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
    if (!github.available) throw new Error("这台服务端还没有配置 GitHub App");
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

export function issuePairingCode(host: HostConfig): Promise<{ id: string; code: string; expiresAt: number }> {
  return cairnFetch(host, "/api/remote/pairing", { method: "POST" });
}

export function revokeDevice(host: HostConfig, id: string): Promise<unknown> {
  return cairnFetch(host, `/api/remote/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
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

export async function fetchComposerDraft(
  host: HostConfig,
  teamId: string,
  scope: string,
): Promise<ComposerDraftSnapshot> {
  const reply = await cairnFetch<unknown>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/drafts/${scope}`,
  );
  return parseComposerDraftSnapshot(reply);
}

export async function saveComposerDraft(
  host: HostConfig,
  teamId: string,
  scope: string,
  content: string,
): Promise<ComposerDraftSnapshot> {
  const reply = await cairnFetch<unknown>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/drafts/${scope}`,
    { method: "PUT", body: { content } },
  );
  return parseComposerDraftSnapshot(reply);
}
