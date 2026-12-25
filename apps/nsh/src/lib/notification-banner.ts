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
