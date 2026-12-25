import type { CodeRequestAnswer } from "../../../../packages/shared/src/protocol/code-request";
import type { SecretRequestAnswer, SecretRequestAnswered } from "../../../../packages/shared/src/protocol/secret-request";
import type { QuestionAnswer } from "../lib/pending-question";
import { type ComposerDraftSnapshot, parseComposerDraftSnapshot } from "../lib/composer-drafts";
import type {
  CairnArtifact,
  CairnMemory,
  CairnMessage,
  ConversationUsageResponse,
  CreateProjectInput,
  CairnProject,
  PatchProjectInput,
  DailyUsageResponse,
  HoldingUpdatesState,
  HostConfig,
  MessageArrival,
  ProjectBranchesResponse,
} from "./types";
import { requestError } from "../lib/request-error";
import { cairnFetch, newClientMessageId } from "./http";

export async function fetchMessages(
  host: HostConfig,
  conversationId: string,
  limit = 40,
): Promise<{
  messages: CairnMessage[];
  activeRun?: unknown;
  holdingUpdates?: HoldingUpdatesState | null;
}> {
  const data = await cairnFetch<{
    messages?: CairnMessage[];
    activeRun?: unknown;
    holdingUpdates?: HoldingUpdatesState | null;
  }>(
    host,
    `/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=${limit}`,
  );
  return {
    messages: Array.isArray(data.messages) ? data.messages : [],
    activeRun: data.activeRun,
    holdingUpdates: data.holdingUpdates ?? null,
  };
}

export function flushHoldingUpdates(
  host: HostConfig,
  teamId: string,
  threadId: string,
): Promise<{ ok: boolean; flushed: boolean }> {
  return cairnFetch<{ ok: boolean; flushed: boolean }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/holding-updates/flush`,
    { method: "POST", body: {} },
  );
}

export interface ClientPresenceBody {
  clientId: string;
  kind: "desktop" | "web";
  focused: boolean;
  activeThreadId: string | null;
  screenLocked: boolean;
  systemIdleSec: number;
  canNotify: boolean;
  seq: number;
  lastActivityAt?: number;
  userActivity?: boolean;
}

export function postClientPresence(
  host: HostConfig,
  teamId: string,
  body: ClientPresenceBody,
): Promise<{ ok: boolean; accepted?: boolean }> {
  return cairnFetch<{ ok: boolean; accepted?: boolean }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/presence`,
    { method: "POST", body },
  );
}

export function retryFailedTurns(host: HostConfig, teamId: string, threadId: string): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/retry`,
    { method: "POST" },
  );
}

interface OutgoingMessage {
  content: string;
  clientMessageId: string;
  projectId?: string | null;
  arrival?: MessageArrival;
}

function postMessage(host: HostConfig, path: string, message: OutgoingMessage): Promise<unknown> {
  const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return cairnFetch(host, path, {
    method: "POST",
    body: {
      content: message.content,
      clientMessageId: message.clientMessageId,
      ...(message.projectId ? { projectId: message.projectId } : {}),
      ...(message.arrival ? { arrival: message.arrival } : {}),
      ...(tz ? { tz } : {}),
    },
  });
}

export function steerChiefMessage(
  host: HostConfig,
  teamId: string,
  threadId: string,
  messageId: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/steer`,
    { method: "POST", body: {} },
  );
}

export function withdrawChiefMessage(
  host: HostConfig,
  teamId: string,
  threadId: string,
  messageId: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE" },
  );
}

export function sendConversationMessage(
  host: HostConfig,
  conversationId: string,
  message: OutgoingMessage,
): Promise<unknown> {
  return postMessage(host, `/api/conversations/${encodeURIComponent(conversationId)}/messages`, message);
}

export function startConversation(host: HostConfig, teamId: string, message: OutgoingMessage): Promise<unknown> {
  return postMessage(host, `/api/teams/${encodeURIComponent(teamId)}/chief/threads`, message);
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

export function answerSecretRequest(host: HostConfig, teamId: string, answer: SecretRequestAnswer): Promise<SecretRequestAnswered> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/secret-requests`, { method: "POST", body: answer });
}

export function answerCodeRequest(host: HostConfig, teamId: string, answer: CodeRequestAnswer): Promise<unknown> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/code-requests`, { method: "POST", body: answer });
}

export function createProject(
  host: HostConfig,
  teamId: string,
  body: CreateProjectInput,
): Promise<{ id: string; name?: string }> {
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

export function fetchAllProjects(host: HostConfig, teamId: string): Promise<CairnProject[]> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/projects?includeArchived=1`);
}

export function setProjectArchived(host: HostConfig, projectId: string, archived: boolean): Promise<unknown> {
  return cairnFetch(host, `/api/projects/${encodeURIComponent(projectId)}/${archived ? "archive" : "unarchive"}`, {
    method: "POST",
  });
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

export async function pickLocalFolder(host: HostConfig): Promise<string | null> {
  const res = await cairnFetch<{ path?: string | null }>(host, "/api/fs/pick", {
    method: "POST",
    body: {},
  });
  return typeof res.path === "string" && res.path.trim().length > 0 ? res.path : null;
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
  if (!upRes.ok) throw requestError(upRes.status, await upRes.text().catch(() => ""));
  return {
    attachmentId: grant.attachmentId,
    key: grant.key,
    fileName: file.name,
    mimeType,
    sizeBytes: file.size,
    token: `![${file.name}](attachment:${grant.key})`,
  };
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
  if (!res.ok) throw requestError(res.status, "");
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
  if (!res.ok) throw requestError(res.status, "");
  return res;
}

export async function fetchAttachmentText(host: HostConfig, attachmentId: string): Promise<string> {
  return (await fetchAttachment(host, attachmentId)).text();
}

export async function fetchAttachmentBytes(host: HostConfig, attachmentId: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetchAttachment(host, attachmentId)).arrayBuffer());
}

export function sendTodoMessage(host: HostConfig, todoId: string, content: string): Promise<unknown> {
  return cairnFetch(host, `/api/todos/${encodeURIComponent(todoId)}/messages`, {
    method: "POST",
    body: { content, clientMessageId: newClientMessageId() },
  });
}

export function renameTodo(host: HostConfig, todoId: string, title: string): Promise<unknown> {
  return cairnFetch(host, `/api/todos/${encodeURIComponent(todoId)}`, { method: "PATCH", body: { title } });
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

