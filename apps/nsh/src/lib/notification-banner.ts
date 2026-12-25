import { type I18nKey, t } from "../i18n";

export interface NotificationRecordLike {
  id?: string;
  type?: string;
  entityId?: string;
  entityRef?: { title?: string; projectId?: string | null } | null;
  agent?: { name?: string } | null;
  snippet?: string | null;
  notice?: unknown;
}

export interface NotificationBanner {
  id: string;
  title: string;
  body: string;
}

const HEADLINE_KEYS: Record<string, I18nKey> = {
  plan_ready: "notify.plan_ready",
  build_review: "notify.build_review",
  coordinator_handoff: "notify.coordinator_handoff",
  chief_message: "notify.chief_message",
  quota_wait: "notify.quota_wait",
  model_fallback: "notify.model_fallback",
  no_machine: "notify.no_machine",
  todo_done: "notify.todo_done",
  todo_failed: "notify.todo_failed",
  schedule_run: "notify.schedule_run",
  watchdog_flag: "notify.watchdog_flag",
};

const TARGET = /^cairn:(thread|todo):(.+)$/;

function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function notificationBanner(record: NotificationRecordLike | undefined): NotificationBanner | null {
  const key = HEADLINE_KEYS[record?.type ?? ""];
  if (!record?.entityId || !key) return null;
  const headline = t(key);
  const subject = record.entityRef?.title?.trim() ?? "";
  const snippet = plain(record.snippet ?? "").slice(0, 180);
  const kind = record.type === "chief_message" ? "thread" : "todo";
  return {
    id: `cairn:${kind}:${record.entityId}`,
    title: subject || record.agent?.name || headline,
    body: snippet ? (record.type === "chief_message" ? snippet : t("notify.bodyWithSnippet", { headline, snippet })) : headline,
  };
}

export function notificationTarget(id: string): { kind: "thread" | "todo"; id: string } | null {
  const match = TARGET.exec(id);
  return match ? { kind: match[1] as "thread" | "todo", id: match[2]! } : null;
}

export interface NotificationDeliveryLike {
  id?: string | null;
  targetClientId?: string | null;
}

export type NotificationDeliveryOutcome =
  | "delivered"
  | "delivery-failed"
  | "ignored-other-client"
  | "ignored-no-banner"
  | "suppressed-watching";

export function extractNotificationDelivery(event: Record<string, unknown>): NotificationDeliveryLike | null {
  const raw = event.delivery;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as { id?: unknown; targetClientId?: unknown };
  const id = typeof obj.id === "string" && obj.id.trim().length > 0 ? obj.id.trim() : null;
  const targetClientId =
    typeof obj.targetClientId === "string" && obj.targetClientId.trim().length > 0 ? obj.targetClientId.trim() : null;
  if (!id && !targetClientId) return null;
  return { id, targetClientId };
}

export function shouldHandleNotificationDelivery(
  delivery: NotificationDeliveryLike | null | undefined,
  clientId: string | null | undefined,
): boolean {
  const target = typeof delivery?.targetClientId === "string" ? delivery.targetClientId.trim() : "";
  const self = typeof clientId === "string" ? clientId.trim() : "";
  if (target.length > 0 && self.length > 0 && target !== self) return false;
  return true;
}

export async function deliverNativeNotification(input: {
  record: NotificationRecordLike | undefined;
  delivery?: NotificationDeliveryLike | null;
  clientId?: string | null;
  isAvailable: boolean;
  backgroundEnabled: boolean;
  isWatching: (target: { kind: "thread" | "todo"; id: string }) => boolean;
  show: (banner: NotificationBanner) => Promise<unknown>;
  onShowError?: () => void;
  reportDeliveryFailed?: (entityId: string, deliveryId: string) => Promise<unknown>;
}): Promise<NotificationDeliveryOutcome> {
  if (!shouldHandleNotificationDelivery(input.delivery, input.clientId)) return "ignored-other-client";
  const banner = notificationBanner(input.record);
  if (!banner) return "ignored-no-banner";
  const target = notificationTarget(banner.id);
  if (target && input.isWatching(target)) return "suppressed-watching";
  const entityId = typeof input.record?.entityId === "string" ? input.record.entityId.trim() : "";
  const deliveryId = typeof input.delivery?.id === "string" ? input.delivery.id.trim() : "";
  const reportFailure = async () => {
    if (!entityId || !deliveryId || !input.reportDeliveryFailed) return;
    await input.reportDeliveryFailed(entityId, deliveryId).catch(() => undefined);
  };
  if (!input.isAvailable || !input.backgroundEnabled) {
    await reportFailure();
    return "delivery-failed";
  }
  try {
    await input.show(banner);
    return "delivered";
  } catch {
    input.onShowError?.();
    await reportFailure();
    return "delivery-failed";
  }
}
