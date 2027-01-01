import { signal, untracked } from "nsh";
import {
  fetchAutomationRuns,
  sendWebhookTest,
} from "../../api/settings-and-integrations";
import { t } from "../../i18n";
import type { AutomationRunRecord } from "../../../../../packages/shared/src/protocol/automations";
import { showToast } from "../../lib/toast";
import { errorText, hostConfig } from "./state";

export interface WebhookTestReceipt {
  url: string;
  ok: boolean;
  status: number;
  body: string;
}

export const automationRuns = signal<{ scheduleId: string | null; runs: AutomationRunRecord[] | null; error: string | null }>({
  scheduleId: null,
  runs: null,
  error: null,
});
export const lastWebhookReceipt = signal<WebhookTestReceipt | null>(null);

export async function loadAutomationRuns(scheduleId: string) {
  const host = hostConfig();
  if (!host) return;
  const held = untracked(automationRuns);
  automationRuns.set({ scheduleId, runs: held.scheduleId === scheduleId ? held.runs : null, error: null });
  try {
    const { runs } = await fetchAutomationRuns(host, scheduleId);
    if (automationRuns().scheduleId === scheduleId) automationRuns.set({ scheduleId, runs, error: null });
  } catch (err) {
    if (automationRuns().scheduleId === scheduleId) automationRuns.set({ scheduleId, runs: null, error: errorText(err) });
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
  const open = automationRuns().scheduleId;
  if (open) void loadAutomationRuns(open);
  return full;
}
