import { attachmentPath } from "../../../../packages/shared/src/protocol/client-api/index";
import type { ArtifactOfAttachment } from "../../../../packages/shared/src/protocol/artifact";
import type { DesignVersionRecord } from "../../../../packages/shared/src/protocol/design";
import type { ArtifactNoteCreate, ArtifactNoteRecord } from "../../../../packages/shared/src/protocol/artifact-note";
import type { CodeRequestAnswer } from "../../../../packages/shared/src/protocol/code-request";
import type { ConnectorRequestAnswer } from "../../../../packages/shared/src/protocol/connector-request";
import type { ProjectCreateAnswer } from "../../../../packages/shared/src/protocol/project-create-request";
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
  GithubReposResponse,
  PatchProjectInput,
  DailyUsageResponse,
  HoldingUpdatesState,
  HostConfig,
  MessageArrival,
  ProjectBranchesResponse,
} from "./types";
import type { TaskApp, TaskAppAction, TaskAppOutput } from "../../../../packages/shared/src/protocol/task-app";
import { requestError } from "../lib/request-error";
import type { SearchResponse } from "../../../../packages/shared/src/protocol/search";
import { CONVERSATION_SEND_TIMEOUT_MS, hostWriteHeaders, nshApiClient } from "./http";

export async function fetchMessages(
  host: HostConfig,
  conversationId: string,
  limit = 40,
): Promise<{
  messages: CairnMessage[];
  activeRun?: unknown;
  holdingUpdates?: HoldingUpdatesState | null;
}> {
  const data = await nshApiClient(host).conversations.messages<{
    messages?: CairnMessage[];
    activeRun?: unknown;
    holdingUpdates?: HoldingUpdatesState | null;
  }>(conversationId, limit);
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
  return nshApiClient(host).chief.flushHolding<{ ok: boolean; flushed: boolean }>(
    teamId,
    threadId,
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
  return nshApiClient(host).chief.presence<{ ok: boolean; accepted?: boolean }>(teamId, body);
}

export function reportNotificationDeliveryFailed(
  host: HostConfig,
  teamId: string,
  entityId: string,
  deliveryId: string,
): Promise<{ ok: boolean }> {
  return nshApiClient(host).chief.notificationDeliveryFailed<{ ok: boolean }>(teamId, entityId, deliveryId);
}

export function retryFailedTurns(
  host: HostConfig,
  teamId: string,
  threadId: string,
): Promise<{ clearedMessageIds?: string[] }> {
  return nshApiClient(host).chief.retry<{ clearedMessageIds?: string[] }>(teamId, threadId);
}

interface OutgoingMessage {
  content: string;
  clientMessageId: string;
  projectId?: string | null;
  arrival?: MessageArrival;
  replyUiContext?: string;
  deferQuestions?: boolean;
}

export function steerChiefMessage(
  host: HostConfig,
  teamId: string,
  threadId: string,
  messageId: string,
): Promise<unknown> {
  return nshApiClient(host).chief.steer(teamId, threadId, messageId);
}

export function withdrawChiefMessage(
  host: HostConfig,
  teamId: string,
  threadId: string,
  messageId: string,
): Promise<unknown> {
  return nshApiClient(host).chief.withdraw(teamId, threadId, messageId);
}

export function sendConversationMessage(
  host: HostConfig,
  conversationId: string,
  message: OutgoingMessage,
): Promise<unknown> {
  return nshApiClient(host, { timeoutMs: CONVERSATION_SEND_TIMEOUT_MS }).conversations.send(conversationId, message);
}

export function startConversation(host: HostConfig, teamId: string, message: OutgoingMessage): Promise<unknown> {
  return nshApiClient(host, { timeoutMs: CONVERSATION_SEND_TIMEOUT_MS }).chief.start(teamId, message);
}

export function stopChiefThread(host: HostConfig, teamId: string, threadId: string): Promise<unknown> {
  return nshApiClient(host).chief.stop(teamId, threadId);
}

export function retryChiefThread(host: HostConfig, teamId: string, threadId: string): Promise<unknown> {
  return nshApiClient(host).chief.retry(teamId, threadId);
}

export function ensureProjectChannel(
  host: HostConfig,
  teamId: string,
  projectId: string,
): Promise<{ threadId?: string; id?: string }> {
  return nshApiClient(host).chief.channel<{ threadId?: string; id?: string }>(teamId, projectId);
}

export function answerChiefQuestion(
  host: HostConfig,
  teamId: string,
  threadId: string,
  requestId: string,
  answers: readonly QuestionAnswer[],
): Promise<unknown> {
  return nshApiClient(host).chief.answer(teamId, threadId, requestId, answers);
}

export function cancelChiefQuestion(host: HostConfig, teamId: string, threadId: string, requestId: string): Promise<unknown> {
  return nshApiClient(host).chief.cancel(teamId, threadId, requestId);
}

export function answerSecretRequest(host: HostConfig, teamId: string, answer: SecretRequestAnswer): Promise<SecretRequestAnswered> {
  return nshApiClient(host).chief.answerSecret<SecretRequestAnswered>(teamId, answer);
}

export function answerCodeRequest(host: HostConfig, teamId: string, answer: CodeRequestAnswer): Promise<unknown> {
  return nshApiClient(host).chief.answerCode(teamId, answer);
}

export function answerConnectorRequest(host: HostConfig, teamId: string, answer: ConnectorRequestAnswer): Promise<unknown> {
  return nshApiClient(host).chief.answerConnector(teamId, answer);
}

export function answerProjectCreateRequest(host: HostConfig, teamId: string, answer: ProjectCreateAnswer): Promise<unknown> {
  return nshApiClient(host).chief.answerProjectCreate(teamId, answer);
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
  return nshApiClient(host).projects.teamCreate<{ id: string; name?: string }>(teamId, payload);
}

export function fetchProjectBranches(
  host: HostConfig,
  projectId: string,
): Promise<ProjectBranchesResponse> {
  return nshApiClient(host).projects.branches<ProjectBranchesResponse>(projectId);
}

export function fetchGithubRepos(
  host: HostConfig,
  opts?: { teamId?: string; q?: string },
): Promise<GithubReposResponse> {
  return nshApiClient(host).github.repos<GithubReposResponse>(opts);
}

export function fetchAllProjects(host: HostConfig, teamId: string): Promise<CairnProject[]> {
  return nshApiClient(host).projects.teamLs<CairnProject[]>(teamId, { includeArchived: true });
}

export function setProjectArchived(host: HostConfig, projectId: string, archived: boolean): Promise<unknown> {
  return archived
    ? nshApiClient(host).projects.archive(projectId)
    : nshApiClient(host).projects.unarchive(projectId);
}

export function deleteProject(host: HostConfig, projectId: string): Promise<unknown> {
  return nshApiClient(host).projects.delete(projectId);
}

export function patchProject(
  host: HostConfig,
  projectId: string,
  body: PatchProjectInput,
): Promise<unknown> {
  return nshApiClient(host).projects.patch(projectId, body);
}

export async function pickLocalFolder(host: HostConfig): Promise<string | null> {
  const res = await nshApiClient(host).fs.pick<{ path?: string | null }>();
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
  const grant = await nshApiClient(host).uploads.grant<{
    uploadUrl: string;
    grant: string;
    key: string;
    attachmentId: string;
  }>({
    kind: "attachment",
    fileName: file.name,
    mimeType,
    size: file.size,
    scope,
  });
  const base = host.url.replace(/\/+$/, "");
  const uploadTarget = grant.uploadUrl.startsWith("http")
    ? `${grant.uploadUrl.replace(/\/+$/, "")}/upload`
    : `${base}${grant.uploadUrl.startsWith("/") ? "" : "/"}${grant.uploadUrl.replace(/\/+$/, "")}/upload`;
  const form = new FormData();
  form.set("grant", grant.grant);
  form.set("file", file, file.name);
  const isSameOrigin = (() => {
    try {
      return new URL(uploadTarget).origin === new URL(base).origin;
    } catch {
      return false;
    }
  })();
  const upRes = await fetch(uploadTarget, {
    method: "POST",
    headers: isSameOrigin ? hostWriteHeaders(host) : { Authorization: `Bearer ${host.token}` },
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

const ATTACHMENT_SOURCE_CACHE_MAX = 24;
const attachmentSourceCache = new Map<string, { attachmentId: string; uri: string }>();
const attachmentSourceInflight = new Map<string, Promise<string>>();

function attachmentSourceCacheKey(host: HostConfig, attachmentId: string, fallbackMime: string): string {
  const base = host.url.replace(/\/+$/, "");
  const path = attachmentPath(attachmentId, fallbackMime === "image/jpeg" ? 960 : undefined);
  return `${base}${path}`;
}

function touchAttachmentSourceCache(key: string, entry: { attachmentId: string; uri: string }): void {
  attachmentSourceCache.delete(key);
  attachmentSourceCache.set(key, entry);
  while (attachmentSourceCache.size > ATTACHMENT_SOURCE_CACHE_MAX) {
    const oldest = attachmentSourceCache.keys().next().value;
    if (oldest === undefined) break;
    attachmentSourceCache.delete(oldest);
  }
}

export function seedAttachmentSourceCache(
  host: HostConfig,
  attachmentId: string,
  fallbackMime: string,
  uri: string,
): void {
  if (!attachmentId || !uri) return;
  touchAttachmentSourceCache(attachmentSourceCacheKey(host, attachmentId, fallbackMime), {
    attachmentId,
    uri,
  });
  touchAttachmentSourceCache(attachmentSourceCacheKey(host, attachmentId, ""), {
    attachmentId,
    uri,
  });
}

export function getCachedAttachmentSource(
  attachmentId: string,
  host?: HostConfig | null,
  fallbackMime?: string,
): string | null {
  if (!attachmentId) return null;
  if (host) {
    const key = attachmentSourceCacheKey(host, attachmentId, fallbackMime ?? "");
    const hit = attachmentSourceCache.get(key);
    if (hit) {
      touchAttachmentSourceCache(key, hit);
      return hit.uri;
    }
    if (fallbackMime !== undefined) return null;
  }
  for (const [key, entry] of attachmentSourceCache) {
    if (entry.attachmentId === attachmentId) {
      touchAttachmentSourceCache(key, entry);
      return entry.uri;
    }
  }
  return null;
}

export function prefetchAttachmentSource(
  host: HostConfig,
  attachment: { attachmentId: string; mime: string },
): Promise<string | null> {
  if (!attachment.attachmentId || attachment.attachmentId.startsWith("local:")) {
    return Promise.resolve(null);
  }
  return attachmentSource(host, attachment.attachmentId, attachment.mime).catch(() => null);
}

export async function attachmentSource(
  host: HostConfig,
  attachmentId: string,
  fallbackMime: string,
): Promise<string> {
  const key = attachmentSourceCacheKey(host, attachmentId, fallbackMime);
  const cached = attachmentSourceCache.get(key);
  if (cached) {
    touchAttachmentSourceCache(key, cached);
    return cached.uri;
  }
  const inflight = attachmentSourceInflight.get(key);
  if (inflight) return inflight;
  const path = attachmentPath(attachmentId, fallbackMime === "image/jpeg" ? 960 : undefined);
  const promise = (async () => {
    const res = await fetch(`${host.url.replace(/\/+$/, "")}${path}`, {
      headers: { Authorization: `Bearer ${host.token}` },
      redirect: "error",
    });
    if (!res.ok) throw requestError(res.status, "");
    const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || fallbackMime;
    const bytes = Buffer.from(await res.arrayBuffer()).toString("base64");
    const uri = `data:${mime};base64,${bytes}`;
    touchAttachmentSourceCache(key, { attachmentId, uri });
    return uri;
  })();
  attachmentSourceInflight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (attachmentSourceInflight.get(key) === promise) {
      attachmentSourceInflight.delete(key);
    }
  }
}

async function fetchAttachment(host: HostConfig, attachmentId: string): Promise<Response> {
  const res = await fetch(`${host.url.replace(/\/+$/, "")}${attachmentPath(attachmentId)}`, {
    headers: { Authorization: `Bearer ${host.token}` },
    redirect: "error",
  });
  if (!res.ok) throw requestError(res.status, "");
  return res;
}

export async function fetchAttachmentText(host: HostConfig, attachmentId: string): Promise<string> {
  return (await fetchAttachment(host, attachmentId)).text();
}

export async function fetchAttachmentBytes(host: HostConfig, attachmentId: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetchAttachment(host, attachmentId)).arrayBuffer());
}

export type WorkspaceMessageFileResponse =
  | { status: "ok"; text: string }
  | { status: "gone" | "unsupported" | "unavailable" | "offline" };

export async function fetchWorkspaceMessageFile(
  host: HostConfig,
  conversationId: string,
  messageId: string,
  path: string,
): Promise<WorkspaceMessageFileResponse> {
  const url = `${host.url.replace(/\/+$/, "")}/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/file`;
  const res = await fetch(url, {
    method: "POST",
    headers: hostWriteHeaders(host, {
      Accept: "application/json",
      "Content-Type": "application/json",
    }),
    body: JSON.stringify({ path }),
  }).catch(() => null);
  if (!res) return { status: "offline" };
  try {
    const data = (await res.json()) as { status?: string; text?: unknown };
    if (res.ok && data.status === "ok" && typeof data.text === "string") {
      return { status: "ok", text: data.text };
    }
    if (data.status === "gone" || data.status === "unsupported" || data.status === "offline") {
      return { status: data.status };
    }
    return { status: "unavailable" };
  } catch {
    return {
      status: res.status === 404 ? "gone" : res.status === 415 ? "unsupported" : res.status === 503 ? "offline" : "unavailable",
    };
  }
}

export function sendTodoMessage(host: HostConfig, todoId: string, content: string, clientMessageId?: string): Promise<unknown> {
  return nshApiClient(host).todos.send(todoId, content, clientMessageId);
}

export function renameTodo(host: HostConfig, todoId: string, title: string): Promise<unknown> {
  return nshApiClient(host).todos.patch(todoId, { title });
}

export function archiveTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return nshApiClient(host).todos.archive(todoId);
}

export function unarchiveTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return nshApiClient(host).todos.unarchive(todoId);
}

export function setTodoQuotaResume(
  host: HostConfig,
  todoId: string,
  resume: boolean,
): Promise<{ userResumeAt: number | null }> {
  return nshApiClient(host).todos.resume<{ userResumeAt: number | null }>(todoId, resume);
}

export async function actOnTodoApp(host: HostConfig, todoId: string, action: TaskAppAction): Promise<TaskApp | null> {
  return (await nshApiClient(host).todos.app<{ app: TaskApp | null }>(todoId, action)).app;
}

export async function fetchTodoAppOutput(host: HostConfig, todoId: string): Promise<string[]> {
  return (await nshApiClient(host).todos.appOutput<TaskAppOutput>(todoId)).lines;
}

export function stopAndDoneTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return nshApiClient(host).todos.stopAndDone(todoId);
}

export function deleteTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return nshApiClient(host).todos.delete(todoId);
}

export function orchestrateTodo(host: HostConfig, todoId: string): Promise<unknown> {
  return nshApiClient(host).todos.orchestrate(todoId);
}

export async function fetchMemories(host: HostConfig, teamId: string): Promise<CairnMemory[]> {
  const data = await nshApiClient(host).memories.ls<CairnMemory[] | { memories?: CairnMemory[] }>(
    teamId,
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
  return nshApiClient(host).memories.patch(teamId, memoryId, body);
}

export function deleteMemory(host: HostConfig, teamId: string, memoryId: string): Promise<unknown> {
  return nshApiClient(host).memories.delete(teamId, memoryId);
}

export async function fetchDesignPages(
  host: HostConfig,
  scope: "todos" | "threads",
  id: string,
  kinds: readonly string[] = ["page"],
): Promise<CairnArtifact[]> {
  const api = nshApiClient(host);
  const data = await (scope === "todos" ? api.todos.design : api.chief.design)<{
    pages: {
      fileName: string;
      kind: string;
      current: { id: string; seq: number; attachmentId: string; createdAt?: number };
    }[];
  }>(id);
  return data.pages
    .filter((page) => kinds.includes(page.kind))
    .map((page) => ({
      id: page.current.id,
      fileName: page.fileName,
      attachmentId: page.current.attachmentId,
      seq: page.current.seq,
      ...(typeof page.current.createdAt === "number" ? { createdAt: page.current.createdAt } : {}),
    }));
}

export function fetchArtifactNotes(host: HostConfig, teamId: string): Promise<ArtifactNoteRecord[]> {
  return nshApiClient(host).artifacts.notes(teamId);
}

export function createArtifactNote(host: HostConfig, teamId: string, note: ArtifactNoteCreate): Promise<ArtifactNoteRecord> {
  return nshApiClient(host).artifacts.addNote(teamId, note);
}

export function updateArtifactNote(host: HostConfig, teamId: string, noteId: string, body: string): Promise<ArtifactNoteRecord> {
  return nshApiClient(host).artifacts.editNote(teamId, noteId, { body });
}

export function deleteArtifactNote(host: HostConfig, teamId: string, noteId: string): Promise<unknown> {
  return nshApiClient(host).artifacts.removeNote(teamId, noteId);
}

export function fetchArtifactOf(host: HostConfig, attachmentId: string): Promise<ArtifactOfAttachment> {
  return nshApiClient(host).artifacts.of(attachmentId);
}

const THREAD_SCOPE_PREFIX = "thread:";

export function fetchDesignVersions(
  host: HostConfig,
  scopeKey: string,
  fileName: string,
): Promise<DesignVersionRecord[]> {
  const api = nshApiClient(host);
  return scopeKey.startsWith(THREAD_SCOPE_PREFIX)
    ? api.artifacts.threadVersions<DesignVersionRecord[]>(scopeKey.slice(THREAD_SCOPE_PREFIX.length), fileName)
    : api.artifacts.todoVersions<DesignVersionRecord[]>(scopeKey, fileName);
}

export function restoreDesignVersion(
  host: HostConfig,
  scopeKey: string,
  fileName: string,
  restoredFromVersionId: string,
): Promise<DesignVersionRecord> {
  const api = nshApiClient(host);
  return scopeKey.startsWith(THREAD_SCOPE_PREFIX)
    ? api.artifacts.restoreThreadVersion<DesignVersionRecord>(scopeKey.slice(THREAD_SCOPE_PREFIX.length), fileName, restoredFromVersionId)
    : api.artifacts.restoreTodoVersion<DesignVersionRecord>(scopeKey, fileName, restoredFromVersionId);
}

export function fetchDailyUsage(
  host: HostConfig,
  teamId: string,
  days = 371,
): Promise<DailyUsageResponse> {
  return nshApiClient(host).usage.daily<DailyUsageResponse>(teamId, days);
}

export function fetchConversationUsage(
  host: HostConfig,
  teamId: string,
): Promise<ConversationUsageResponse> {
  return nshApiClient(host).usage.conversations<ConversationUsageResponse>(teamId);
}

export async function fetchComposerDraft(
  host: HostConfig,
  teamId: string,
  scope: string,
): Promise<ComposerDraftSnapshot> {
  const reply = await nshApiClient(host).drafts.get<unknown>(teamId, scope);
  return parseComposerDraftSnapshot(reply);
}

export async function saveComposerDraft(
  host: HostConfig,
  teamId: string,
  scope: string,
  content: string,
): Promise<ComposerDraftSnapshot> {
  const reply = await nshApiClient(host).drafts.save<unknown>(teamId, scope, content);
  return parseComposerDraftSnapshot(reply);
}

export function searchWorkspace(host: HostConfig, query: string): Promise<SearchResponse> {
  return nshApiClient(host).search.query<SearchResponse>(query);
}
