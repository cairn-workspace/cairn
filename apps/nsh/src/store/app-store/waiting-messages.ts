import { CHIEF_MESSAGE_MERGED, CHIEF_MESSAGE_READ, NOTHING_TO_STOP } from "../../../../../packages/shared/src/records/build";
import { signal } from "nsh";
import { sendQueuedMessageNow, withdrawMessage } from "../../api/cairn-client";
import type { CairnMessage } from "../../api/types";
import { RequestError } from "../../lib/request-error";
import { showToast } from "../../lib/toast";
import { bootstrapData, currentConversationId, errorText, hostConfig, messages, sessionBridge } from "./state";

const withdrawn = new Set<string>();

export const wasWithdrawn = (messageId: string) => withdrawn.has(messageId);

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

function whyNot(err: unknown): string {
  const code = err instanceof RequestError ? err.code : null;
  if (code === CHIEF_MESSAGE_READ || code === NOTHING_TO_STOP) return "这条消息已经发出去了，不能撤回";
  if (code === CHIEF_MESSAGE_MERGED) return "这条消息已经和其他消息合在一起，不能撤回";
  return `撤回失败：${errorText(err)}`;
}

export async function withdraw(messageId: string): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const thread = currentConversationId();
  if (!host || !teamId || !thread) return false;
  withdrawn.add(messageId);
  try {
    await withdrawMessage(host, teamId, thread, messageId);
    messages.update((all) => all.filter((m) => m.id !== messageId));
    return true;
  } catch (err) {
    withdrawn.delete(messageId);
    showToast(whyNot(err));
    return false;
  } finally {
    await sessionBridge.refreshBootstrapQuiet();
  }
}
