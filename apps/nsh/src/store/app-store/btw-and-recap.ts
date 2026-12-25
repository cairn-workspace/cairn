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
}

export const btwCards = signal<Record<string, BtwCardEntry | undefined>>({});
export const taskRecaps = signal<Record<string, TaskThreadRecapRecord | undefined>>({});
const dismissedRecapSummaries = signal<Record<string, string | undefined>>({});

let nextBtwSeq = 1;
const recapInFlight = new Map<string, Promise<void>>();

export function btwCardFor(scope: string): BtwCardEntry | null {
  return btwCards()[scope] ?? null;
}

export function dismissBtwCard(scope: string): void {
  btwCards.update((all) => {
    if (!(scope in all)) return all;
    const next = { ...all };
    delete next[scope];
    return next;
  });
}

function setBtwCard(scope: string, entry: BtwCardEntry): void {
  btwCards.update((all) => ({ ...all, [scope]: entry }));
}

async function runBtwRequest(
  scope: string,
  question: string,
  exec: () => Promise<BtwSideQuestionResult>,
): Promise<boolean> {
  const id = nextBtwSeq++;
  setBtwCard(scope, {
    id,
    scope,
    question,
    loading: true,
    answer: null,
    error: null,
    mode: null,
    cacheSafe: true,
    toolsDisabled: true,
  });
  try {
    const res = await exec();
    const cur = btwCards()[scope];
    if (!cur || cur.id !== id) return true;
    if (res.ok && typeof res.answer === "string" && res.answer.trim() !== "") {
      setBtwCard(scope, {
        id,
        scope,
        question,
        loading: false,
        answer: res.answer.trim(),
        error: null,
        mode: res.mode,
        cacheSafe: res.cacheSafe,
        toolsDisabled: res.toolsDisabled,
      });
      return true;
    }
    setBtwCard(scope, {
      id,
      scope,
      question,
      loading: false,
      answer: null,
      error: res.error || t("btw.failedFallback"),
      mode: res.mode ?? "isolated_read_only",
      cacheSafe: res.cacheSafe ?? true,
      toolsDisabled: res.toolsDisabled ?? true,
    });
    return true;
  } catch (err) {
    const cur = btwCards()[scope];
    if (cur && cur.id === id) {
      setBtwCard(scope, {
        id,
        scope,
        question,
        loading: false,
        answer: null,
        error: errorText(err),
        mode: "isolated_read_only",
        cacheSafe: true,
        toolsDisabled: true,
      });
    }
    return true;
  }
}

export async function askBtwForConversation(scope: string, question: string): Promise<boolean> {
  const trimmed = question.trim();
  if (!trimmed) {
    showToast(t("btw.emptyQuestion"));
    return false;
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
    showToast(t("btw.emptyQuestion"));
    return false;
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
      // Recap is strictly read-only enrichment; ignore transient/404 errors silently.
    } finally {
      recapInFlight.delete(key);
    }
  })();
  recapInFlight.set(key, promise);
  return promise;
}
