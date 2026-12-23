import { signal } from "nsh";
import { fetchWebSearch, putWebSearch, testWebSearch, type WebProvider, type WebSearchConfigResponse, type WebSearchUpdateBody } from "../api/web-search";
import { RequestError } from "../lib/request-error";
import type { ConnectionResult } from "../ui/connection-test";
import { bootstrapData, hostConfig } from "./app-store";

const loaded = signal<{ from: string; config: WebSearchConfigResponse } | null>(null);
export const webSearchError = signal("");

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function where() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  return host && teamId ? { host, teamId, key: `${host.url} ${teamId}` } : null;
}

export function webSearch(): WebSearchConfigResponse | null {
  const at = where();
  const held = loaded();
  return at && held?.from === at.key ? held.config : null;
}

export async function loadWebSearch(): Promise<void> {
  const at = where();
  if (!at) return;
  webSearchError.set("");
  try {
    const config = await fetchWebSearch(at.host, at.teamId);
    loaded.set({ from: at.key, config });
  } catch (err) {
    webSearchError.set(err instanceof RequestError && err.status === 404 ? "这台服务器的版本还不支持，更新后再打开这里。" : reason(err));
  }
}

export async function saveWebSearch(body: WebSearchUpdateBody): Promise<string | null> {
  const at = where();
  if (!at) return "没有连接服务器";
  try {
    const config = await putWebSearch(at.host, at.teamId, body);
    loaded.set({ from: at.key, config });
    return null;
  } catch (err) {
    return reason(err);
  }
}

export async function checkSearchEngine(engine: { provider: WebProvider; label: string }, typed: { apiKey?: string; baseUrl?: string }): Promise<ConnectionResult> {
  const failed = (detail: string): ConnectionResult => ({ ok: false, title: `${engine.label} 没有连上`, detail });
  const at = where();
  if (!at) return failed("没有连接服务器");
  try {
    const found = await testWebSearch(at.host, at.teamId, { provider: engine.provider, ...typed });
    if (!found.ok) return failed(found.error ?? "服务器没有说明原因");
    const results = found.resultCount > 0 ? `返回 ${found.resultCount} 条结果${found.sampleTitle ? `：${found.sampleTitle}` : ""}` : "没有返回结果";
    return { ok: true, title: `${engine.label} 连接正常`, detail: `${found.latencyMs} ms · ${results}` };
  } catch (err) {
    return failed(reason(err));
  }
}
