import { signal, untracked } from "nsh";
import { fetchUnread, markRead } from "../../api/cairn-client";
import type { NotificationRecordLike } from "../../lib/notification-banner";
import { activeTaskTodo } from "./panels";
import { bootstrapData, currentConversationId, hostConfig } from "./state";

const unread = signal<ReadonlySet<string>>(new Set());

function set(entityId: string, isUnread: boolean) {
  const next = new Set(untracked(unread));
  if (isUnread) next.add(entityId);
  else next.delete(entityId);
  unread.set(next);
}

export function noteUnread(record: NotificationRecordLike | undefined) {
  if (record?.entityId) set(record.entityId, record.readAt == null);
}

export async function loadUnread() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  try {
    unread.set(new Set(await fetchUnread(host, teamId)));
  } catch {
    return;
  }
}

const threadOf = (projectId: string | null) => {
  const data = bootstrapData();
  return projectId === null ? data?.coordinatorChief?.threadId : data?.chiefThreads.find((t) => t.projectId === projectId)?.id;
};

export function conversationUnread(projectId: string | null): boolean {
  const thread = threadOf(projectId);
  return thread !== undefined && unread().has(thread);
}

export function readWhatIsOpen() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const open = [currentConversationId(), activeTaskTodo()?.id].filter((id): id is string => typeof id === "string" && unread().has(id));
  if (!host || !teamId) return;
  untracked(() => {
    for (const id of open) {
      set(id, false);
      void markRead(host, teamId, id).catch(() => undefined);
    }
  });
}
