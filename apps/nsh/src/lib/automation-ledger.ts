import type { CairnSchedule } from "../api/types";

export interface AutomationDeliveryRecord {
  id: string;
  source?: string | null;
  eventType?: string | null;
  status: string;
  scheduleId?: string | null;
  error?: string | null;
  payloadSummary?: string | null;
  createdAt?: number | string | null;
}

export interface AutomationRunRecord {
  id: string;
  scheduleId?: string | null;
  triggerKind?: string | null;
  triggerKey?: string | null;
  status: string;
  error?: string | null;
  summary?: string | null;
  createdAt?: number | string | null;
}

export interface AutomationActivityResponse {
  runs: AutomationRunRecord[];
  deliveries: AutomationDeliveryRecord[];
}

export interface TriggerSyncResult {
  projectId: string;
  synced: number;
  created: number;
  updated: number;
  disabled: number;
  errors?: { file?: string; message?: string }[];
}

export type LedgerTone = "ok" | "error" | "running" | "skipped";

export interface AutomationLedgerItem {
  id: string;
  entryKind: "delivery" | "run";
  title: string;
  subtitle: string;
  status: string;
  tone: LedgerTone;
  createdAt: number;
  error: string | null;
  payloadSummary: string | null;
  retryScheduleId: string | null;
}

export function isRepoYamlSchedule(
  schedule: Pick<CairnSchedule, "sourceKind" | "sourceFile">,
): boolean {
  if (schedule.sourceKind === "repo_yaml" || schedule.sourceKind === "yaml") return true;
  return typeof schedule.sourceFile === "string" && schedule.sourceFile.trim().length > 0;
}

export function isWebhookSchedule(schedule: Pick<CairnSchedule, "kind">): boolean {
  return schedule.kind === "webhook";
}

export function buildWebhookUrl(hostUrl: string, token: string): string {
  const base = hostUrl.replace(/\/+$/, "");
  return `${base}/api/webhook/schedule/${encodeURIComponent(token)}`;
}

export function buildWebhookCurlSnippet(webhookUrl: string): string {
  return `curl -X POST "${webhookUrl}" -H "Content-Type: application/json" -H "X-Cairn-Signature-256: sha256=<hmac>" -d '{"event":"ping"}'`;
}

function classifyTone(status: string): LedgerTone {
  const s = status.toLowerCase();
  if (s === "failed" || s === "error" || s === "rejected") return "error";
  if (s === "running" || s === "queued" || s === "pending") return "running";
  if (s === "skipped" || s === "ignored" || s === "deduplicated") return "skipped";
  return "ok";
}

function toTimestampMs(value: number | string | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function normalizeActivityItems(
  activity: AutomationActivityResponse | null | undefined,
): AutomationLedgerItem[] {
  const items: AutomationLedgerItem[] = [];
  for (const d of activity?.deliveries ?? []) {
    const label = [d.source, d.eventType].filter(Boolean).join(" · ") || "webhook";
    items.push({
      id: d.id,
      entryKind: "delivery",
      title: label,
      subtitle: d.status,
      status: d.status,
      tone: classifyTone(d.status),
      createdAt: toTimestampMs(d.createdAt),
      error: d.error ?? null,
      payloadSummary: d.payloadSummary ?? null,
      retryScheduleId: d.scheduleId ?? null,
    });
  }
  for (const r of activity?.runs ?? []) {
    const label = r.triggerKind ? `${r.triggerKind}${r.triggerKey ? ` · ${r.triggerKey}` : ""}` : "run";
    items.push({
      id: r.id,
      entryKind: "run",
      title: label,
      subtitle: r.status,
      status: r.status,
      tone: classifyTone(r.status),
      createdAt: toTimestampMs(r.createdAt),
      error: r.error ?? null,
      payloadSummary: r.summary ?? null,
      retryScheduleId: r.scheduleId ?? null,
    });
  }
  items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  return items;
}

export function formatTriggerSyncSummary(result: TriggerSyncResult) {
  return {
    synced: result.synced,
    created: result.created,
    updated: result.updated,
    disabled: result.disabled,
    errorCount: Array.isArray(result.errors) ? result.errors.length : 0,
  };
}
