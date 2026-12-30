import {
  type CairnHttpMethod,
  createCairnApiClient,
} from "../../../../packages/shared/src/protocol/client-api/index";
import { requestError, unreachableError } from "../lib/request-error";
import { nshApiClient } from "./http";
import { type HostConfig, isReadyHostConfig } from "./types";

export interface BtwSideQuestionUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface BtwHistoryTurn {
  question: string;
  answer: string;
}

export interface BtwContextWindow {
  maxTurns: number;
  maxChars: number;
  totalTurns: number;
}

export interface BtwAskOptions {
  history?: readonly BtwHistoryTurn[];
  onDelta?: (delta: string) => void;
  model?: string;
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
  contextTruncated?: boolean;
  contextWindow?: BtwContextWindow;
  runtime?: string;
  usage?: BtwSideQuestionUsage;
}

function parseSseChunk(
  buffer: string,
  onDelta?: (delta: string) => void,
  onDone?: (result: BtwSideQuestionResult) => void,
): string {
  const parts = buffer.split("\n\n");
  const remainder = parts.pop() ?? "";
  for (const part of parts) {
    for (const line of part.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const raw = trimmed.slice("data:".length).trim();
      if (!raw) continue;
      try {
        const event = JSON.parse(raw) as {
          type?: string;
          delta?: string;
          result?: BtwSideQuestionResult;
          error?: string;
        };
        if (event.type === "delta" && typeof event.delta === "string") {
          onDelta?.(event.delta);
        } else if (event.type === "done" && event.result) {
          onDone?.(event.result);
        } else if (event.type === "error" && typeof event.error === "string") {
          onDone?.({
            ok: false,
            question: "",
            error: event.error,
            mode: "isolated_read_only",
            cacheSafe: true,
            toolsDisabled: true,
            persisted: false,
          });
        }
      } catch {}
    }
  }
  return remainder;
}

async function postBtw(
  host: HostConfig,
  method: CairnHttpMethod,
  path: string,
  baseBody: unknown,
  options?: BtwAskOptions,
): Promise<BtwSideQuestionResult> {
  if (!isReadyHostConfig(host)) {
    throw unreachableError(path);
  }
  const url = `${host.url.trim().replace(/\/+$/, "")}${path}`;
  const wantsStream = Boolean(options?.onDelta);
  const bodyPayload: Record<string, unknown> =
    baseBody && typeof baseBody === "object" ? { ...(baseBody as Record<string, unknown>) } : {};
  const question = typeof bodyPayload.question === "string" ? bodyPayload.question : "";
  if (options?.history && options.history.length > 0) {
    bodyPayload.history = options.history;
  }
  if (wantsStream) {
    bodyPayload.stream = true;
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${host.token}`,
        Accept: wantsStream ? "text/event-stream, application/json" : "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyPayload),
    });
  } catch {
    throw unreachableError(url);
  }
  if (!res.ok) throw requestError(res.status, await res.text().catch(() => ""));
  const contentType = res.headers?.get?.("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    return (await res.json()) as BtwSideQuestionResult;
  }
  let doneResult: BtwSideQuestionResult | null = null;
  let accumulated = "";
  const handleDelta = (delta: string) => {
    accumulated += delta;
    options?.onDelta?.(delta);
  };
  const handleDone = (result: BtwSideQuestionResult) => {
    doneResult = result;
  };
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = parseSseChunk(buffer, handleDelta, handleDone);
    }
    buffer += decoder.decode();
    if (buffer.trim() !== "") {
      parseSseChunk(`${buffer}\n\n`, handleDelta, handleDone);
    }
  } else {
    const text = await res.text();
    parseSseChunk(`${text}\n\n`, handleDelta, handleDone);
  }
  if (doneResult) return doneResult;
  return {
    ok: accumulated.trim() !== "",
    question,
    ...(accumulated.trim() !== "" ? { answer: accumulated.trim() } : { error: "empty stream" }),
    mode: "isolated_read_only",
    cacheSafe: true,
    toolsDisabled: true,
    persisted: false,
  };
}

function btwClient(host: HostConfig, options?: BtwAskOptions) {
  if (!options?.onDelta && (!options?.history || options.history.length === 0)) {
    return nshApiClient(host);
  }
  return createCairnApiClient(<T = unknown>(method: CairnHttpMethod, path: string, body?: unknown) =>
    postBtw(host, method, path, body, options) as Promise<T>,
  );
}

export function askOarBtw(
  host: HostConfig,
  sessionId: string,
  question: string,
  options?: BtwAskOptions,
): Promise<BtwSideQuestionResult> {
  return btwClient(host, options).oar.btw<BtwSideQuestionResult>(sessionId, question, options?.model);
}

export function askChiefBtw(
  host: HostConfig,
  teamId: string,
  threadId: string,
  question: string,
  options?: BtwAskOptions,
): Promise<BtwSideQuestionResult> {
  return btwClient(host, options).chief.btw<BtwSideQuestionResult>(teamId, threadId, question, options?.model);
}

export function askTodoBtw(
  host: HostConfig,
  todoId: string,
  question: string,
  options?: BtwAskOptions,
): Promise<BtwSideQuestionResult> {
  return btwClient(host, options).todos.btw<BtwSideQuestionResult>(todoId, question, options?.model);
}
