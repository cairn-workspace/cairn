import { signal } from "nsh";
import { fetchTracing, putTracing, testTracing, type TracingConnection, type TracingSettings, type TracingUpdateBody } from "../api/tracing";
import { t } from "../i18n";
import { RequestError } from "../lib/request-error";
import { isLoopback, serviceLabel } from "../lib/tracing";
import type { ConnectionResult } from "../ui/connection-test";
import { bootstrapData, hostConfig } from "./app-store";

const loaded = signal<{ from: string; settings: TracingSettings } | null>(null);
export const tracingError = signal("");

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function where() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  return host && teamId ? { host, teamId, key: `${host.url} ${teamId}` } : null;
}

export function tracing(): TracingSettings | null {
  const at = where();
  const held = loaded();
  return at && held?.from === at.key ? held.settings : null;
}

export async function loadTracing(): Promise<void> {
  const at = where();
  if (!at) return;
  tracingError.set("");
  try {
    const settings = await fetchTracing(at.host, at.teamId);
    loaded.set({ from: at.key, settings });
  } catch (err) {
    tracingError.set(err instanceof RequestError && err.status === 404 ? t("storeWeb.unsupportedVersion") : reason(err));
  }
}

export async function saveTracing(body: TracingUpdateBody): Promise<string | null> {
  const at = where();
  if (!at) return t("storeWeb.notConnected");
  try {
    const settings = await putTracing(at.host, at.teamId, body);
    loaded.set({ from: at.key, settings });
    return null;
  } catch (err) {
    return reason(err);
  }
}

export async function checkTracing(connection: TracingConnection): Promise<ConnectionResult> {
  const label = serviceLabel(connection.service);
  const failed = (detail: string): ConnectionResult => ({ ok: false, title: t("storeWeb.connectFailed", { label }), detail });
  const at = where();
  if (!at) return failed(t("storeWeb.notConnected"));
  try {
    const found = await testTracing(at.host, at.teamId, connection);
    if (found.ok) {
      const project = found.projectName ? ` · ${t("tracing.test.project", { name: found.projectName })}` : "";
      return { ok: true, title: t("storeWeb.connectedTitle", { label }), detail: `${found.latencyMs} ms${project}` };
    }
    if (found.problem === "refused") return failed(connection.service === "langfuse" ? t("tracing.test.refusedLangfuse") : t("tracing.test.refused"));
    if (found.problem === "unreachable") {
      const cause = t("tracing.test.unreachable", { detail: found.detail ?? "" });
      return failed(isLoopback(connection.address) ? `${cause}\n${t("tracing.address.loopback")}` : cause);
    }
    return failed(t("tracing.test.answer", { detail: found.detail ?? "" }));
  } catch (err) {
    return failed(reason(err));
  }
}
