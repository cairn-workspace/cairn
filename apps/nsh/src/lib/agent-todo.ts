import type { AgentTodoItem, AgentTodoState, OarStreamRecord } from "../api/types";

const MAX_ITEMS = 64;

function isAgentTodoState(value: unknown): value is AgentTodoState {
  return value === "todo" || value === "doing" || value === "done";
}

export function normalizeAgentTodo(raw: unknown): AgentTodoItem[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
      ? (raw as { items: unknown[] }).items
      : null;
  if (!list) return [];
  const items: AgentTodoItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const text = (entry as { text?: unknown }).text;
    const state = (entry as { state?: unknown }).state;
    if (typeof text !== "string") continue;
    const trimmed = text.trim();
    if (!trimmed || !isAgentTodoState(state)) continue;
    items.push({ text: trimmed, state });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

export function agentTodoFromRecords(records: readonly OarStreamRecord[]): AgentTodoItem[] {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (!rec || rec.kind !== "tool" || typeof rec.payload !== "object" || rec.payload === null) continue;
    const payload = rec.payload as {
      todo?: unknown;
      items?: unknown;
      call?: { todo?: unknown };
    };
    const items = normalizeAgentTodo(payload.todo ?? payload.call?.todo ?? payload.items);
    if (items.length > 0) return items;
  }
  return [];
}

export function resolveAgentTodo(
  records: readonly OarStreamRecord[],
  fallback: readonly AgentTodoItem[],
): AgentTodoItem[] {
  const fromRecords = agentTodoFromRecords(records);
  if (fromRecords.length > 0) return fromRecords;
  return fallback.length > 0 ? [...fallback] : [];
}

export interface AgentTodoSummary {
  total: number;
  done: number;
  doing: number;
  todo: number;
  activeIndex: number;
  activeItem: AgentTodoItem | null;
}

export function summarizeAgentTodo(items: readonly AgentTodoItem[]): AgentTodoSummary {
  let done = 0;
  let doing = 0;
  let todo = 0;
  let activeIndex = -1;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.state === "done") {
      done += 1;
    } else if (item.state === "doing") {
      doing += 1;
      if (activeIndex === -1) activeIndex = i;
    } else {
      todo += 1;
    }
  }
  return {
    total: items.length,
    done,
    doing,
    todo,
    activeIndex,
    activeItem: activeIndex >= 0 ? (items[activeIndex] ?? null) : null,
  };
}
