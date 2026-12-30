import { readFile } from "fs/promises";
import { homedir } from "os";
import process from "process";
import { localHostConfigPath } from "../lib/platform-guards";
import {
  type CairnApiClient,
  type CairnHttpMethod,
  createCairnApiClient,
  machineSpeechModelPath,
  transcriptionsSessionPath,
} from "../../../../packages/shared/src/protocol/client-api/index";
import { requestError, unreachableError } from "../lib/request-error";
import { isReadyHostConfig } from "./types";
import type { CairnBootstrap, CairnTodo, HostConfig, TranscribeSessionResponse } from "./types";

interface RawHostFile {
  hosts?: {
    activeId?: string;
    remotes?: {
      id?: string;
      name?: string;
      url?: string;
      environmentId?: string;
      relay?: { url?: string; roomId?: string; responderPublicKey?: string };
    }[];
    deviceTokens?: Record<string, string>;
    envDeviceTokens?: Record<string, string>;
  };
}

export async function loadLocalHostConfig(): Promise<HostConfig | null> {
  try {
    const home = homedir();
    const cfgPath = localHostConfigPath(home, undefined, process.env);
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
    const relay =
      active.relay?.url && active.relay?.roomId && active.relay?.responderPublicKey
        ? {
            url: active.relay.url,
            roomId: active.relay.roomId,
            responderPublicKey: active.relay.responderPublicKey,
          }
        : undefined;
    return {
      id: active.id ?? cleanUrl,
      name: active.name ?? cleanUrl,
      url: cleanUrl,
      token,
      source: "local-config",
      ...(relay ? { relay } : {}),
    };
  } catch {
    return null;
  }
}

export const CONVERSATION_SEND_TIMEOUT_MS = 15_000;

function timeoutError(path: string, timeoutMs: number): Error {
  const err = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s (${path})`);
  err.name = "TimeoutError";
  return err;
}

export type LocalHostReattachHandler = (staleHost: HostConfig) => Promise<HostConfig | null>;

let localHostReattachHandler: LocalHostReattachHandler | null = null;

export function setLocalHostReattachHandler(handler: LocalHostReattachHandler | null): void {
  localHostReattachHandler = handler;
}

async function tryReattachLocalHost(
  host: HostConfig,
  override?: LocalHostReattachHandler | null,
): Promise<HostConfig | null> {
  if (host.source !== "this-computer") return null;
  const handler = override === undefined ? localHostReattachHandler : override;
  if (!handler) return null;
  const refreshed = await handler(host).catch(() => null);
  if (!isReadyHostConfig(refreshed)) return null;
  if (refreshed.url.trim().replace(/\/+$/, "") === host.url.trim().replace(/\/+$/, "")) return null;
  return refreshed;
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hostOrigin(rawUrl: string): string | null {
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return null;
  }
}

export function hostWriteHeaders(
  host: HostConfig,
  extra?: Record<string, string>,
): Record<string, string> {
  const origin = hostOrigin(host.url);
  return {
    Authorization: `Bearer ${host.token}`,
    ...(origin !== null ? { Origin: origin } : {}),
    ...extra,
  };
}

export async function cairnFetch<T>(
  host: HostConfig,
  path: string,
  init?: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number },
  reattachOverride?: LocalHostReattachHandler | null,
): Promise<T> {
  if (!isReadyHostConfig(host)) {
    throw unreachableError(path);
  }
  const method = (init?.method ?? "GET").toUpperCase();
  const url = `${host.url.trim().replace(/\/+$/, "")}${path}`;
  const headers: Record<string, string> = WRITE_METHODS.has(method)
    ? hostWriteHeaders(host, { Accept: "application/json", ...init?.headers })
    : {
        Authorization: `Bearer ${host.token}`,
        Accept: "application/json",
        ...init?.headers,
      };
  const bodyStr = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
  if (bodyStr !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const timeoutMs = init?.timeoutMs;
  const controller = timeoutMs !== undefined && timeoutMs > 0 ? new AbortController() : null;
  let timedOut = false;
  const timer =
    controller !== null && timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  let res: Response;
  try {
    res = await fetch(url, {
      method: init?.method ?? "GET",
      headers,
      body: bodyStr,
      ...(controller !== null ? { signal: controller.signal } : {}),
    });
  } catch {
    if (timedOut && timeoutMs !== undefined) {
      throw timeoutError(path, timeoutMs);
    }
    const refreshed = await tryReattachLocalHost(host, reattachOverride);
    if (refreshed) {
      return cairnFetch<T>(refreshed, path, init, null);
    }
    throw unreachableError(url);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (!res.ok) throw requestError(res.status, await res.text().catch(() => ""));
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function nshApiClient(host: HostConfig, opts?: { timeoutMs?: number }): CairnApiClient {
  return createCairnApiClient(
    <T = unknown>(method: CairnHttpMethod, path: string, body?: unknown) =>
      cairnFetch<T>(host, path, {
        method,
        ...(body === undefined ? {} : { body }),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      }),
    { newClientMessageId },
  );
}

export type BootstrapSnapshot =
  | { status: "changed"; data: CairnBootstrap; etag: string | null }
  | { status: "unchanged"; etag: string };

export function fetchBootstrapIfChanged(
  host: HostConfig,
  priorEtag: null,
): Promise<{ status: "changed"; data: CairnBootstrap; etag: string | null }>;
export function fetchBootstrapIfChanged(host: HostConfig, priorEtag: string): Promise<BootstrapSnapshot>;
export function fetchBootstrapIfChanged(
  host: HostConfig,
  priorEtag: string | null,
): Promise<BootstrapSnapshot>;
export async function fetchBootstrapIfChanged(
  host: HostConfig,
  priorEtag: string | null,
): Promise<BootstrapSnapshot> {
  const url = `${host.url.replace(/\/+$/, "")}/api/bootstrap`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${host.token}`,
    Accept: "application/json",
    "X-Cairn-Bootstrap-Mode": "skeleton",
  };
  if (priorEtag !== null) headers["If-None-Match"] = priorEtag;
  let res: Response;
  try {
    res = await fetch(url, { method: "GET", headers });
  } catch {
    const refreshed = await tryReattachLocalHost(host);
    if (refreshed) {
      const retryUrl = `${refreshed.url.replace(/\/+$/, "")}/api/bootstrap`;
      res = await fetch(retryUrl, {
        method: "GET",
        headers: { ...headers, Authorization: `Bearer ${refreshed.token}` },
      }).catch(() => {
        throw unreachableError(retryUrl);
      });
    } else {
      throw unreachableError(url);
    }
  }
  if (res.status === 304) {
    if (priorEtag === null) throw requestError(304, "");
    return { status: "unchanged", etag: priorEtag };
  }
  if (!res.ok) throw requestError(res.status, await res.text().catch(() => ""));
  return { status: "changed", data: (await res.json()) as CairnBootstrap, etag: res.headers.get("etag") };
}

export function fetchTodoDetail(host: HostConfig, todoId: string): Promise<CairnTodo> {
  return nshApiClient(host).todos.get<CairnTodo>(todoId);
}

export function requestTranscribeSession(
  host: HostConfig,
  teamId: string,
  body: { machineId: string; model: string; vocabulary: readonly string[] },
): Promise<TranscribeSessionResponse> {
  return cairnFetch<TranscribeSessionResponse>(
    host,
    transcriptionsSessionPath(teamId),
    { method: "POST", body },
  );
}

export function changeSpeechModel(
  host: HostConfig,
  machineId: string,
  modelId: string,
  method: "POST" | "DELETE",
): Promise<{ ok: true }> {
  return cairnFetch(
    host,
    machineSpeechModelPath(machineId, modelId),
    { method },
  );
}

export function newClientMessageId(): string {
  return `nsh-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

