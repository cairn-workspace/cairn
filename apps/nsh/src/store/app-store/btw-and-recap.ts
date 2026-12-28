import { signal } from "nsh";
import {
  askChiefBtw,
  askOarBtw,
  askTodoBtw,
  type BtwSideQuestionResult,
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
  type ModelChoiceView,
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
const sideChatModelOverrides = signal<Record<string, ModelChoiceView | undefined>>({});

export function sideChatModelOverrideOf(scope: string): ModelChoiceView | null {
  return sideChatModelOverrides()[scope] ?? null;
}

export function setSideChatModelOverride(scope: string, model: ModelChoiceView | null): void {
  sideChatModelOverrides.update((all) => {
    if (!model) {
      if (!(scope in all)) return all;
      const next = { ...all };
      delete next[scope];
      return next;
    }
    return { ...all, [scope]: model };
  });
}

let nextBtwSeq = 1;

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

export async function askBtwForConversation(scope: string, question: string, model?: string): Promise<boolean> {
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
  const chosenModel = model ?? sideChatModelOverrides()[scope]?.modelId;
  const view = activeView();
  if (view.kind === "worker") {
    const todo = currentTodo();
    if (todo?.oarSessionId) {
      const sid = todo.oarSessionId;
      return runBtwRequest(scope, trimmed, () => askOarBtw(host, sid, trimmed, chosenModel));
    }
    if (todo) {
      const tid = todo.id;
      return runBtwRequest(scope, trimmed, () => askTodoBtw(host, tid, trimmed, chosenModel));
    }
  }
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!teamId || !threadId) {
    showToast(t("btw.noActiveThread"));
    return false;
  }
  return runBtwRequest(scope, trimmed, () => askChiefBtw(host, teamId, threadId, trimmed, chosenModel));
}

export async function askBtwForTaskThread(todoId: string, question: string, model?: string): Promise<boolean> {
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
  const chosenModel = model ?? sideChatModelOverrides()[scope]?.modelId;
  const todo = activeTodos().find((item) => item.id === todoId);
  if (todo?.oarSessionId) {
    const sid = todo.oarSessionId;
    return runBtwRequest(scope, trimmed, () => askOarBtw(host, sid, trimmed, chosenModel));
  }
  return runBtwRequest(scope, trimmed, () => askTodoBtw(host, todoId, trimmed, chosenModel));
}

export async function askBtwForScope(scope: string, question: string, model?: string): Promise<boolean> {
  if (scope.startsWith("todo:")) {
    return askBtwForTaskThread(scope.slice("todo:".length), question, model);
  }
  return askBtwForConversation(scope, question, model);
}
