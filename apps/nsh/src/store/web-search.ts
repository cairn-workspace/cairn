import { signal } from "nsh";
import { fetchWebSearch, putWebSearch, testWebSearch, type WebProvider, type WebSearchConfigResponse, type WebSearchUpdateBody } from "../api/web-search";
import { RequestError } from "../lib/request-error";
import { t } from "../i18n";
import { NBSP } from "../ui/typography-tokens";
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
    webSearchError.set(err instanceof RequestError && err.status === 404 ? t("storeWeb.unsupportedVersion") : reason(err));
  }
}

export async function saveWebSearch(body: WebSearchUpdateBody): Promise<string | null> {
  const at = where();
  if (!at) return t("storeWeb.notConnected");
  try {
    const config = await putWebSearch(at.host, at.teamId, body);
    loaded.set({ from: at.key, config });
    return null;
  } catch (err) {
    return reason(err);
  }
}

export async function checkSearchEngine(engine: { provider: WebProvider; label: string }, typed: { apiKey?: string; baseUrl?: string }): Promise<ConnectionResult> {
  const failed = (detail: string): ConnectionResult => ({ ok: false, title: t("storeWeb.connectFailed", { label: engine.label }), detail });
  const at = where();
  if (!at) return failed(t("storeWeb.notConnected"));
  try {
    const found = await testWebSearch(at.host, at.teamId, { provider: engine.provider, ...typed });
    if (!found.ok) return failed(found.error ?? t("storeWeb.noReason"));
    const results = found.resultCount > 0
      ? (found.sampleTitle ? t("storeWeb.resultsWithSample", { count: found.resultCount, sample: found.sampleTitle }) : t("storeWeb.resultsCount", { count: found.resultCount }))
      : t("storeWeb.noResults");
    return { ok: true, title: t("storeWeb.connectedTitle", { label: engine.label }), detail: `${found.latencyMs}${NBSP}ms · ${results}` };
  } catch (err) {
    return failed(reason(err));
  }
}
