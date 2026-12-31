import { signal } from "nsh";
import {
  askChiefBtw,
  askOarBtw,
  askTodoBtw,
  type BtwAskOptions,
  type BtwHistoryTurn,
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
  prepareScopedAttachmentsForSend,
  sideChatAttachmentScope,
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
  readonly contextTruncated?: boolean;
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

const MAX_CLIENT_BTW_HISTORY = 12;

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

function priorBtwHistory(scope: string): BtwHistoryTurn[] {
  const existing = btwCardFor(scope)?.turns ?? [];
  return existing
    .filter(
      (item) =>
        !item.loading &&
        !item.error &&
        typeof item.answer === "string" &&
        item.answer.trim() !== "" &&
        item.question.trim() !== "",
    )
    .slice(-MAX_CLIENT_BTW_HISTORY)
    .map((item) => ({
      question: item.question.trim(),
      answer: (item.answer ?? "").trim(),
    }));
}

async function runBtwRequest(
  scope: string,
  question: string,
  exec: (options: BtwAskOptions) => Promise<BtwSideQuestionResult>,
): Promise<boolean> {
  const history = priorBtwHistory(scope);
  const id = nextBtwSeq++;
  let streamed = "";
  appendBtwTurn(scope, {
    id,
    question,
    loading: true,
    answer: null,
    error: null,
    mode: null,
    cacheSafe: true,
    toolsDisabled: true,
    contextTruncated: false,
    createdAt: Date.now(),
  });
  try {
    const res = await exec({
      ...(history.length > 0 ? { history } : {}),
      onDelta: (delta) => {
        if (!delta) return;
        streamed += delta;
        updateBtwTurn(scope, id, {
          answer: streamed,
          error: null,
        });
      },
    });
    if (res.ok && typeof res.answer === "string" && res.answer.trim() !== "") {
      updateBtwTurn(scope, id, {
        loading: false,
        answer: res.answer.trim(),
        error: null,
        mode: res.mode,
        cacheSafe: res.cacheSafe,
        toolsDisabled: res.toolsDisabled,
        contextTruncated: Boolean(res.contextTruncated),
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
      contextTruncated: Boolean(res.contextTruncated),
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
      contextTruncated: false,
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
      return runBtwRequest(scope, trimmed, (opts) =>
        askOarBtw(host, sid, trimmed, { ...opts, ...(chosenModel ? { model: chosenModel } : {}) }),
      );
    }
    if (todo) {
      const tid = todo.id;
      return runBtwRequest(scope, trimmed, (opts) =>
        askTodoBtw(host, tid, trimmed, { ...opts, ...(chosenModel ? { model: chosenModel } : {}) }),
      );
    }
  }
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!teamId || !threadId) {
    showToast(t("btw.noActiveThread"));
    return false;
  }
  return runBtwRequest(scope, trimmed, (opts) =>
    askChiefBtw(host, teamId, threadId, trimmed, { ...opts, ...(chosenModel ? { model: chosenModel } : {}) }),
  );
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
    return runBtwRequest(scope, trimmed, (opts) =>
      askOarBtw(host, sid, trimmed, { ...opts, ...(chosenModel ? { model: chosenModel } : {}) }),
    );
  }
  return runBtwRequest(scope, trimmed, (opts) =>
    askTodoBtw(host, todoId, trimmed, { ...opts, ...(chosenModel ? { model: chosenModel } : {}) }),
  );
}

export async function askBtwForScope(scope: string, question: string, model?: string): Promise<boolean> {
  const attScope = sideChatAttachmentScope(scope);
  const prepared = prepareScopedAttachmentsForSend(attScope, question);
  if (!prepared.ok) return false;
  const { content, restore } = prepared;
  const ok = scope.startsWith("todo:")
    ? await askBtwForTaskThread(scope.slice("todo:".length), content, model)
    : await askBtwForConversation(scope, content, model);
  if (!ok) restore();
  return ok;
}
