import { signal } from "nsh";
import {
  askChiefBtw,
  askOarBtw,
  askTodoBtw,
  type BtwSideQuestionResult,
  fetchTodoRecap,
  type TaskThreadRecapRecord,
} from "../../api/btw-and-recap";
import { t } from "../../i18n";
import { showToast } from "../../lib/toast";
import {
  activeTodos,
  activeView,
  bootstrapData,
  currentConversationId,
  currentTodo,
  errorText,
  hostConfig,
} from "./state";

export interface SideChatTurn {
  readonly id: number;
  readonly question: string;
  readonly loading: boolean;
  readonly answer: string | null;
  readonly error: string | null;
  readonly mode: "native" | "isolated_read_only" | null;
  readonly cacheSafe: boolean;
  readonly toolsDisabled: boolean;
  readonly createdAt: number;
}

export interface BtwCardEntry {
  readonly id: number;
  readonly scope: string;
  readonly question: string;
  readonly loading: boolean;
  readonly answer: string | null;
  readonly error: string | null;
  readonly mode: "native" | "isolated_read_only" | null;
  readonly cacheSafe: boolean;
  readonly toolsDisabled: boolean;
  readonly turns: readonly SideChatTurn[];
}

export const btwCards = signal<Record<string, BtwCardEntry | undefined>>({});
export const taskRecaps = signal<Record<string, TaskThreadRecapRecord | undefined>>({});
const dismissedRecapSummaries = signal<Record<string, string | undefined>>({});

let nextBtwSeq = 1;
const recapInFlight = new Map<string, Promise<void>>();

export function btwCardFor(scope: string): BtwCardEntry | null {
  return btwCards()[scope] ?? null;
}

function buildEntry(scope: string, turns: readonly SideChatTurn[]): BtwCardEntry {
  const latest = turns[turns.length - 1];
  return {
    id: latest?.id ?? 0,
    scope,
    question: latest?.question ?? "",
    loading: latest?.loading ?? false,
    answer: latest?.answer ?? null,
    error: latest?.error ?? null,
    mode: latest?.mode ?? null,
    cacheSafe: latest?.cacheSafe ?? true,
    toolsDisabled: latest?.toolsDisabled ?? true,
    turns,
  };
}

export function openSideChat(scope: string): void {
  btwCards.update((all) => {
    if (all[scope]) return all;
    return { ...all, [scope]: buildEntry(scope, []) };
  });
}

export function clearSideChat(scope: string): void {
  btwCards.update((all) => {
    if (!(scope in all)) return all;
    return { ...all, [scope]: buildEntry(scope, []) };
  });
}

export function dismissBtwCard(scope: string): void {
  btwCards.update((all) => {
    if (!(scope in all)) return all;
    const next = { ...all };
    delete next[scope];
    return next;
  });
}

function appendBtwTurn(scope: string, turn: SideChatTurn): void {
  btwCards.update((all) => {
    const existing = all[scope]?.turns ?? [];
    return { ...all, [scope]: buildEntry(scope, [...existing, turn]) };
  });
}

function updateBtwTurn(scope: string, turnId: number, patch: Partial<SideChatTurn>): void {
  btwCards.update((all) => {
    const current = all[scope];
    if (!current) return all;
    if (!current.turns.some((item) => item.id === turnId)) return all;
    const nextTurns = current.turns.map((item) => (item.id === turnId ? { ...item, ...patch } : item));
    return { ...all, [scope]: buildEntry(scope, nextTurns) };
  });
}

async function runBtwRequest(
  scope: string,
  question: string,
  exec: () => Promise<BtwSideQuestionResult>,
): Promise<boolean> {
  const id = nextBtwSeq++;
  appendBtwTurn(scope, {
    id,
    question,
    loading: true,
    answer: null,
    error: null,
    mode: null,
    cacheSafe: true,
    toolsDisabled: true,
    createdAt: Date.now(),
  });
  try {
    const res = await exec();
    if (res.ok && typeof res.answer === "string" && res.answer.trim() !== "") {
      updateBtwTurn(scope, id, {
        loading: false,
        answer: res.answer.trim(),
        error: null,
        mode: res.mode,
        cacheSafe: res.cacheSafe,
        toolsDisabled: res.toolsDisabled,
      });
      return true;
    }
    updateBtwTurn(scope, id, {
      loading: false,
      answer: null,
      error: res.error || t("btw.failedFallback"),
      mode: res.mode ?? "isolated_read_only",
      cacheSafe: res.cacheSafe ?? true,
      toolsDisabled: res.toolsDisabled ?? true,
    });
    return true;
  } catch (err) {
    updateBtwTurn(scope, id, {
      loading: false,
      answer: null,
      error: errorText(err),
      mode: "isolated_read_only",
      cacheSafe: true,
      toolsDisabled: true,
    });
    return true;
  }
}

export async function askBtwForConversation(scope: string, question: string): Promise<boolean> {
  const trimmed = question.trim();
  if (!trimmed) {
    openSideChat(scope);
    return true;
  }
  const host = hostConfig();
  if (!host) {
    showToast(t("btw.notConnected"));
    return false;
  }
  const view = activeView();
  if (view.kind === "worker") {
    const todo = currentTodo();
    if (todo?.oarSessionId) {
      const sid = todo.oarSessionId;
      return runBtwRequest(scope, trimmed, () => askOarBtw(host, sid, trimmed));
    }
    if (todo) {
      const tid = todo.id;
      return runBtwRequest(scope, trimmed, () => askTodoBtw(host, tid, trimmed));
    }
  }
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!teamId || !threadId) {
    showToast(t("btw.noActiveThread"));
    return false;
  }
  return runBtwRequest(scope, trimmed, () => askChiefBtw(host, teamId, threadId, trimmed));
}

export async function askBtwForTaskThread(todoId: string, question: string): Promise<boolean> {
  const trimmed = question.trim();
  const scope = `todo:${todoId}`;
  if (!trimmed) {
    openSideChat(scope);
    return true;
  }
  const host = hostConfig();
  if (!host) {
    showToast(t("btw.notConnected"));
    return false;
  }
  const todo = activeTodos().find((item) => item.id === todoId);
  if (todo?.oarSessionId) {
    const sid = todo.oarSessionId;
    return runBtwRequest(scope, trimmed, () => askOarBtw(host, sid, trimmed));
  }
  return runBtwRequest(scope, trimmed, () => askTodoBtw(host, todoId, trimmed));
}

export async function askBtwForScope(scope: string, question: string): Promise<boolean> {
  if (scope.startsWith("todo:")) {
    return askBtwForTaskThread(scope.slice("todo:".length), question);
  }
  return askBtwForConversation(scope, question);
}

export function taskRecapOf(todoId: string): TaskThreadRecapRecord | null {
  return taskRecaps()[todoId] ?? null;
}

export function isTaskRecapDismissed(todoId: string): boolean {
  const recap = taskRecaps()[todoId];
  if (!recap) return false;
  return dismissedRecapSummaries()[todoId] === recap.summary;
}

export function dismissTaskRecap(todoId: string): void {
  const recap = taskRecaps()[todoId];
  if (!recap) return;
  dismissedRecapSummaries.update((all) => ({ ...all, [todoId]: recap.summary }));
}

export async function loadTaskThreadRecap(todoId: string): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  const key = `${host.url}|${todoId}`;
  const existing = recapInFlight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const recap = await fetchTodoRecap(host, todoId);
      if (recap && typeof recap.summary === "string" && recap.summary.trim() !== "") {
        taskRecaps.update((all) => ({ ...all, [todoId]: recap }));
      }
    } catch {
      return;
    } finally {
      recapInFlight.delete(key);
    }
  })();
  recapInFlight.set(key, promise);
  return promise;
}
