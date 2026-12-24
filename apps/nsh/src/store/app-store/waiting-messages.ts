import { signal } from "nsh";
import { sendQueuedMessageNow } from "../../api/cairn-client";
import type { CairnMessage } from "../../api/types";
import { showToast } from "../../lib/toast";
import { bootstrapData, currentConversationId, errorText, hostConfig, sessionBridge } from "./state";

const sentToWait = signal<readonly string[]>([]);

export function noteQueued(clientMessageId: string) {
  sentToWait.update((ids) => [...ids, clientMessageId]);
  return () => sentToWait.update((ids) => ids.filter((id) => id !== clientMessageId));
}

export function isQueued(message: Pick<CairnMessage, "id" | "clientMessageId">): boolean {
  if (sentToWait().some((id) => message.clientMessageId === id || message.id === `local-${id}`)) return true;
  const thread = bootstrapData()?.chiefThreads.find((t) => t.id === currentConversationId());
  return thread?.pending?.some((p) => p.messageId === message.id && p.state === "queued") ?? false;
}

export async function sendNow(messageId: string): Promise<void> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const thread = currentConversationId();
  if (!host || !teamId || !thread) return;
  try {
    await sendQueuedMessageNow(host, teamId, thread, messageId);
  } catch (err) {
    showToast(`发送失败：${errorText(err)}`);
  } finally {
    await sessionBridge.refreshBootstrapQuiet();
  }
}
