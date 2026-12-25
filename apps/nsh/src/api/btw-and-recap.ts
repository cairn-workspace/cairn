import type { HostConfig } from "./types";
import { cairnFetch } from "./http";

export interface BtwSideQuestionUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface BtwSideQuestionResult {
  ok: boolean;
  question: string;
  answer?: string;
  error?: string;
  mode: "native" | "isolated_read_only";
  cacheSafe: boolean;
  toolsDisabled: boolean;
  persisted: boolean;
  runtime?: string;
  usage?: BtwSideQuestionUsage;
}

export interface TaskThreadRecapRecord {
  todoId: string;
  sleeping: boolean;
  sessionStatus: string | null;
  phase: string;
  summary: string;
  goal: string;
  state: string;
  nextStep: string;
  wordCount: number;
  source: "oar_records" | "db_messages" | "todo_only";
  cached: boolean;
  updatedAt: number;
}

export function askOarBtw(
  host: HostConfig,
  sessionId: string,
  question: string,
): Promise<BtwSideQuestionResult> {
  return cairnFetch<BtwSideQuestionResult>(
    host,
    `/api/oar/sessions/${encodeURIComponent(sessionId)}/btw`,
    { method: "POST", body: { question } },
  );
}

export function askChiefBtw(
  host: HostConfig,
  teamId: string,
  threadId: string,
  question: string,
): Promise<BtwSideQuestionResult> {
  return cairnFetch<BtwSideQuestionResult>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/btw`,
    { method: "POST", body: { question } },
  );
}

export function askTodoBtw(
  host: HostConfig,
  todoId: string,
  question: string,
): Promise<BtwSideQuestionResult> {
  return cairnFetch<BtwSideQuestionResult>(
    host,
    `/api/todos/${encodeURIComponent(todoId)}/btw`,
    { method: "POST", body: { question } },
  );
}

export function fetchTodoRecap(
  host: HostConfig,
  todoId: string,
): Promise<TaskThreadRecapRecord> {
  return cairnFetch<TaskThreadRecapRecord>(
    host,
    `/api/todos/${encodeURIComponent(todoId)}/recap`,
  );
}
