import type { VoiceStatusResponse, VoiceTtsStreamEvent } from "../../../../packages/shared/src/protocol/voice-wire";
import { readServerEvents } from "./server-events";
import { readFile } from "fs/promises";
import { homedir } from "os";
import { isDevApp } from "../lib/app-identity";
import { requestError, unreachableError } from "../lib/request-error";
import type { CairnBootstrap, HostConfig, TranscribeSessionResponse } from "./types";

interface RawHostFile {
  hosts?: {
    activeId?: string;
    remotes?: { id?: string; name?: string; url?: string; environmentId?: string }[];
    deviceTokens?: Record<string, string>;
    envDeviceTokens?: Record<string, string>;
  };
}

export async function loadLocalHostConfig(): Promise<HostConfig | null> {
  if (isDevApp()) return null;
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
  }).catch(() => {
    throw unreachableError(url);
  });
  if (!res.ok) throw requestError(res.status, await res.text().catch(() => ""));
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function fetchBootstrap(host: HostConfig): Promise<CairnBootstrap> {
  return cairnFetch<CairnBootstrap>(host, "/api/bootstrap");
}

export function requestTranscribeSession(
  host: HostConfig,
  teamId: string,
  body: { machineId: string; model: string; vocabulary: readonly string[] },
): Promise<TranscribeSessionResponse> {
  return cairnFetch<TranscribeSessionResponse>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/transcriptions/session`,
    { method: "POST", body },
  );
}

export function fetchVoiceStatus(host: HostConfig, teamId: string): Promise<VoiceStatusResponse> {
  return cairnFetch<VoiceStatusResponse>(host, `/api/teams/${encodeURIComponent(teamId)}/voice/status`);
}

export async function speakReply(
  host: HostConfig,
  teamId: string,
  body: { text: string; provider?: string; localModelId?: string; voice?: string; allowLocalFallback?: boolean },
  onEvent: (event: VoiceTtsStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(`${host.url.replace(/\/+$/, "")}/api/teams/${encodeURIComponent(teamId)}/voice/speak`, {
    method: "POST",
    headers: { Authorization: `Bearer ${host.token}`, Accept: "text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw requestError(res.status, await res.text().catch(() => ""));
  await readServerEvents(res, (_, data) => onEvent(data as VoiceTtsStreamEvent), signal);
}

export function changeSpeechModel(
  host: HostConfig,
  machineId: string,
  modelId: string,
  method: "POST" | "DELETE",
): Promise<{ ok: true }> {
  return cairnFetch(
    host,
    `/api/machines/${encodeURIComponent(machineId)}/speech-models/${encodeURIComponent(modelId)}`,
    { method },
  );
}

export function newClientMessageId(): string {
  return `nsh-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

