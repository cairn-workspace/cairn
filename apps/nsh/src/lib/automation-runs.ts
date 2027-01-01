import type { CairnSchedule } from "../api/types";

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
