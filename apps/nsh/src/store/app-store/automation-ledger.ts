import { signal } from "nsh";
import {
  fetchAutomationActivity,
  sendWebhookTest,
  syncProjectTriggers,
} from "../../api/settings-and-integrations";
import { t } from "../../i18n";
import { type AutomationActivityResponse, formatTriggerSyncSummary, type TriggerSyncResult } from "../../lib/automation-ledger";
import { errorText } from "../../lib/request-error";
import { showToast } from "../../lib/toast";
import { loadSchedules } from "./settings";
import { hostConfig } from "./state";

export interface WebhookTestReceipt {
  url: string;
  ok: boolean;
  status: number;
  body: string;
}

export const automationActivity = signal<AutomationActivityResponse>({ runs: [], deliveries: [] });
export const automationActivityStatus = signal<"idle" | "loading" | "ready" | "error">("idle");
export const automationActivityError = signal<string | null>(null);
export const syncingTriggers = signal(false);
export const lastWebhookReceipt = signal<WebhookTestReceipt | null>(null);

export async function loadAutomationActivity(projectId?: string) {
  const host = hostConfig();
  if (!host) return;
  if (automationActivityStatus() !== "ready") automationActivityStatus.set("loading");
  try {
    const data = await fetchAutomationActivity(host, { projectId, limit: 50 });
    automationActivity.set(data);
    automationActivityError.set(null);
    automationActivityStatus.set("ready");
  } catch (err) {
    automationActivityError.set(errorText(err));
    automationActivityStatus.set("error");
  }
}

export async function syncRepoTriggersForProject(
  projectId: string,
): Promise<TriggerSyncResult | null> {
  const host = hostConfig();
  if (!host || syncingTriggers()) return null;
  syncingTriggers.set(true);
  try {
    const result = await syncProjectTriggers(host, projectId);
    const summary = formatTriggerSyncSummary(result);
    showToast(
      t("automations.syncDone", {
        synced: summary.synced,
        created: summary.created,
        updated: summary.updated,
      }),
      { tone: summary.errorCount > 0 ? "error" : "ok" },
    );
    await Promise.all([loadSchedules(), loadAutomationActivity()]);
    return result;
  } catch (err) {
    showToast(`${t("automations.syncFailed")}: ${errorText(err)}`);
    return null;
  } finally {
    syncingTriggers.set(false);
  }
}

export async function testWebhookAutomation(webhookUrl: string): Promise<WebhookTestReceipt | null> {
  if (!webhookUrl.trim()) return null;
  const receipt = await sendWebhookTest(webhookUrl.trim());
  const full: WebhookTestReceipt = { url: webhookUrl.trim(), ...receipt };
  lastWebhookReceipt.set(full);
  showToast(
    full.ok
      ? t("automations.webhookTestOk", { status: full.status })
      : t("automations.webhookTestFail", { status: full.status }),
    { tone: full.ok ? "ok" : "error" },
  );
  void loadAutomationActivity();
  return full;
}
