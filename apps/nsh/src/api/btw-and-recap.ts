import { nshApiClient } from "./http";
import type { HostConfig } from "./types";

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

export function askOarBtw(
  host: HostConfig,
  sessionId: string,
  question: string,
): Promise<BtwSideQuestionResult> {
  return nshApiClient(host).oar.btw<BtwSideQuestionResult>(sessionId, question);
}

export function askChiefBtw(
  host: HostConfig,
  teamId: string,
  threadId: string,
  question: string,
): Promise<BtwSideQuestionResult> {
  return nshApiClient(host).chief.btw<BtwSideQuestionResult>(teamId, threadId, question);
}

export function askTodoBtw(
  host: HostConfig,
  todoId: string,
  question: string,
): Promise<BtwSideQuestionResult> {
  return nshApiClient(host).todos.btw<BtwSideQuestionResult>(todoId, question);
}
