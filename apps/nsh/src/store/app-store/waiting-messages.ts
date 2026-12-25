import { signal } from "nsh";
import { sendQueuedMessageNow, withdrawChiefMessage } from "../../api/cairn-client";
import type { CairnMessage } from "../../api/types";
import { showToast } from "../../lib/toast";
import { bootstrapData, currentConversationId, errorText, hostConfig, messages, sessionBridge } from "./state";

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

async function changeQueued(
  messageId: string,
  change: typeof sendQueuedMessageNow,
  failed: string,
): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const thread = currentConversationId();
  if (!host || !teamId || !thread) return false;
  try {
    await change(host, teamId, thread, messageId);
    return true;
  } catch (err) {
    showToast(`${failed}：${errorText(err)}`);
    return false;
  } finally {
    await sessionBridge.refreshBootstrapQuiet();
  }
}

export function sendNow(messageId: string): Promise<boolean> {
  return changeQueued(messageId, sendQueuedMessageNow, "发送失败");
}

export async function withdrawQueued(messageId: string): Promise<void> {
  const gone = await changeQueued(messageId, withdrawChiefMessage, "撤回失败");
  if (gone) messages.update((prev) => prev.filter((m) => m.id !== messageId));
}
