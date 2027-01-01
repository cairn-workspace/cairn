import type { AutomationRunRecord, AutomationRunStatus } from "../../../../packages/shared/src/protocol/automations";
import type { CairnSchedule } from "../api/types";
import { t, type I18nKey } from "../i18n";

export type AutomationRun = AutomationRunRecord;
export type RunTone = "running" | "error" | "done" | "waiting";

const OUTCOMES: Record<AutomationRunStatus, { key: I18nKey; tone: RunTone }> = {
  accepted: { key: "automations.run.running", tone: "running" },
  started: { key: "automations.run.running", tone: "running" },
  completed: { key: "automations.run.completed", tone: "done" },
  no_update: { key: "automations.run.noUpdate", tone: "done" },
  failed: { key: "automations.run.failed", tone: "error" },
  timed_out: { key: "automations.run.timedOut", tone: "error" },
  paused_retry_cap: { key: "automations.run.failed", tone: "error" },
  paused_human_takeover: { key: "automations.run.takenOver", tone: "waiting" },
  skipped_running: { key: "automations.run.skippedRunning", tone: "waiting" },
  skipped_precheck: { key: "automations.run.skippedCheck", tone: "waiting" },
  skipped_filter: { key: "automations.run.skippedCheck", tone: "waiting" },
  duplicate: { key: "automations.run.skippedCheck", tone: "waiting" },
};

export function runOutcome(status: AutomationRunStatus): { text: string; tone: RunTone } {
  const { key, tone } = OUTCOMES[status];
  return { text: t(key), tone };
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
