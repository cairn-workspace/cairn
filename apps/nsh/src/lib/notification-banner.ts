export interface NotificationRecordLike {
  id?: string;
  type?: string;
  entityId?: string;
  entityRef?: { title?: string; projectId?: string | null } | null;
  agent?: { name?: string } | null;
  snippet?: string | null;
  notice?: unknown;
  readAt?: number | null;
}

export interface NotificationBanner {
  id: string;
  title: string;
  body: string;
}

const HEADLINES: Record<string, string> = {
  plan_ready: "计划等你确认",
  build_review: "改动等你验收",
  coordinator_handoff: "任务已交接",
  chief_message: "Coordinator 有新消息",
  quota_wait: "额度用完，已暂停",
  model_fallback: "已换用备用模型",
  no_machine: "没有在线的电脑",
  todo_done: "任务已完成",
  todo_failed: "任务失败",
  schedule_run: "自动化已运行",
  watchdog_flag: "任务可能卡住了",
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
  const headline = HEADLINES[record?.type ?? ""];
  if (!record?.entityId || !headline) return null;
  const subject = record.entityRef?.title?.trim() ?? "";
  const snippet = plain(record.snippet ?? "").slice(0, 180);
  const kind = record.type === "chief_message" ? "thread" : "todo";
  return {
    id: `cairn:${kind}:${record.entityId}`,
    title: subject || record.agent?.name || headline,
    body: snippet ? (record.type === "chief_message" ? snippet : `${headline}：${snippet}`) : headline,
  };
}

export function notificationTarget(id: string): { kind: "thread" | "todo"; id: string } | null {
  const match = TARGET.exec(id);
  return match ? { kind: match[1] as "thread" | "todo", id: match[2]! } : null;
}
