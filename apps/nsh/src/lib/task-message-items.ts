import type { CairnMessage } from "../api/types";
import { extractAutomationTrigger, extractMessageText, isPureSystemNoise } from "./format";
import { projectWorkTrace, type TraceItem, visibleReply } from "./work-trace";

const atOf = (message: CairnMessage): { at?: number } => {
  const at = new Date(message.createdAt ?? Number.NaN).getTime();
  return Number.isFinite(at) ? { at } : {};
};

const FOLLOW_UP = /^Scheduled follow-up you set earlier:/i;

function userItem(message: CairnMessage): TraceItem {
  const text = extractMessageText(message.content);
  const item: TraceItem = { key: message.id, kind: "user", text, ...atOf(message) };
  const trigger = extractAutomationTrigger(message.content);
  if (trigger) return { ...item, sender: "system", systemKind: "schedule", title: trigger.name };
  switch (message.origin) {
    case "notification":
      return { ...item, sender: "system", systemKind: "notification" };
    case "automation":
    case "system":
      return {
        ...item,
        sender: "system",
        systemKind: message.clientMessageId?.startsWith("schedule-") || FOLLOW_UP.test(text.trim()) ? "schedule" : "system",
      };
    case "synthetic":
    case "task-prompt":
    case "coordinator":
      return { ...item, sender: "coordinator" };
    case "user":
      return { ...item, sender: "owner" };
    default:
      return item;
  }
}

/** A task without a session keeps its history as messages; they are read as the same items a session has. */
export function taskMessageItems(messages: readonly CairnMessage[]): TraceItem[] {
  return messages.flatMap((message): TraceItem[] => {
    if (isPureSystemNoise(message)) return [];
    if (message.role === "user") return [userItem(message)];
    const work = projectWorkTrace({ kind: "message", msg: message });
    const text = extractMessageText(visibleReply(message.content));
    return [
      ...(work.steps.length > 0
        ? [{ key: `${message.id}:work`, kind: "work" as const, text: "", steps: work.steps, durationMs: work.durationMs, ...atOf(message) }]
        : []),
      ...(text.length > 0 ? [{ key: message.id, kind: "assistant" as const, text, ...atOf(message) }] : []),
    ];
  });
}
