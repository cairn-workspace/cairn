import { sameTracingHost } from "../../../../packages/shared/src/tools/tracing-settings";
import type { TracingConnection, TracingService, TracingSettings } from "../api/tracing";
import { t } from "../i18n";

export const TRACING_SERVICES: readonly TracingService[] = ["langfuse", "otlp"];

export interface TracingDraft {
  service: TracingService;
  address: string;
  publicKey: string;
  key: string;
}

export const serviceLabel = (service: TracingService): string => (service === "langfuse" ? "Langfuse" : t("tracing.service.other"));

export const serviceMark = (service: TracingService): string => (service === "langfuse" ? "langfuse" : "opentelemetry");

function hostOf(address: string): string | null {
  try {
    const url = new URL(address.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
}

export const isWebAddress = (address: string): boolean => Boolean(hostOf(address));

export function isLoopback(address: string): boolean {
  const host = hostOf(address);
  return host === "localhost" || host === "[::1]" || Boolean(host?.startsWith("127."));
}

export function keepsSavedKey(draft: TracingDraft, saved: TracingSettings): boolean {
  return saved.hasKey && saved.service === draft.service && saved.address !== null && sameTracingHost(saved.address, draft.address.trim());
}

export function isComplete(draft: TracingDraft, saved: TracingSettings): boolean {
  if (!isWebAddress(draft.address)) return false;
  if (draft.service === "otlp") return true;
  return draft.publicKey.trim().length > 0 && (draft.key.trim().length > 0 || keepsSavedKey(draft, saved));
}

export function isChanged(draft: TracingDraft, saved: TracingSettings): boolean {
  return (
    saved.address === null ||
    draft.key.trim().length > 0 ||
    draft.service !== saved.service ||
    draft.address.trim() !== saved.address ||
    (draft.service === "langfuse" && draft.publicKey.trim() !== (saved.publicKey ?? ""))
  );
}

export function connectionOf(draft: TracingDraft): TracingConnection {
  return {
    service: draft.service,
    address: draft.address.trim(),
    ...(draft.service === "langfuse" ? { publicKey: draft.publicKey.trim() } : {}),
    ...(draft.key.trim() ? { key: draft.key.trim() } : {}),
  };
}
