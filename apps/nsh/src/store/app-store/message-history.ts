import { batch, signal } from "nsh";
import type { SearchMessageHit } from "../../../../../packages/shared/src/protocol/search";
import { cairnFetch } from "../../api/http";
import { fetchMessages } from "../../api/cairn-client";
import { parseOrchestrationSourceRef } from "../../../../../packages/shared/src/records/todo";
import type { ActiveView, CairnTodo } from "../../api/types";
import { showToast } from "../../lib/toast";
import { loadCoordinatorRecords } from "./oar-streams";
import { bootstrapData, currentConversationId, errorText, hostConfig, messages } from "./state";

export const MESSAGE_PAGE = 40;
const SEARCH_PAGE = 200;

export const hasEarlierMessages = signal(false);
export const earlierMessagesLoading = signal(false);
export const readConversation = signal<string | null>(null);
export const soughtMessage = signal<{ threadId: string; messageId: string; query: string } | null>(null);

export async function loadEarlierMessages(count = MESSAGE_PAGE): Promise<boolean> {
  const host = hostConfig();
  const conversation = currentConversationId();
  const first = messages()[0]?.id;
  if (!host || !conversation || !first || !hasEarlierMessages() || earlierMessagesLoading()) return false;
  earlierMessagesLoading.set(true);
  try {
    const page = await fetchMessages(host, conversation, count, first);
    if (currentConversationId() !== conversation || messages()[0]?.id !== first) return false;
    batch(() => {
      hasEarlierMessages.set(page.hasEarlier);
      messages.set([...page.messages, ...messages()]);
    });
    void loadCoordinatorRecords(host, conversation, { earlier: true });
    return page.messages.length > 0;
  } catch (err) {
    showToast(`更早的消息读取失败：${errorText(err)}`);
    return false;
  } finally {
    earlierMessagesLoading.set(false);
  }
}

export async function loadBackTo(messageId: string): Promise<boolean> {
  while (!messages().some((m) => m.id === messageId)) {
    if (!(await loadEarlierMessages(SEARCH_PAGE))) return false;
  }
  return true;
}

export function viewOfConversation(threadId: string): ActiveView | null {
  const boot = bootstrapData();
  if (!boot) return null;
  if (threadId === (boot.coordinatorChief?.threadId ?? boot.chiefThreads[0]?.id)) return { kind: "coordinator" };
  const projectId = boot.chiefThreads.find((t) => t.id === threadId)?.projectId;
  if (!projectId || boot.chiefThreads.find((t) => t.projectId === projectId)?.id !== threadId) return null;
  return { kind: "project", projectId };
}

export function conversationName(view: ActiveView): string {
  if (view.kind === "coordinator") return "Coordinator";
  return bootstrapData()?.projects.find((p) => p.id === view.projectId)?.name ?? "项目总管";
}

export function startedIn(todo: CairnTodo): ActiveView | null {
  const from = todo.sourceRef ? parseOrchestrationSourceRef(todo.sourceRef) : null;
  return from ? viewOfConversation(from.threadId) : null;
}

export async function searchMessages(query: string): Promise<SearchMessageHit[]> {
  const host = hostConfig();
  if (!host) return [];
  const reply = await cairnFetch<{ messages?: SearchMessageHit[] }>(host, `/api/search?q=${encodeURIComponent(query)}`);
  return (reply.messages ?? []).filter((hit) => viewOfConversation(hit.threadId));
}
