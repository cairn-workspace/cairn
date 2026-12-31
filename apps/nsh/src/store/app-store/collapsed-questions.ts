import { signal, Storage } from "nsh";
import type { CairnBootstrap, CairnMessage } from "../../api/types";
import {
  getCollapsedQuestionIds,
  hydrateCollapsedQuestions,
  isQuestionCollapsed as readPendingCollapsed,
  parseCollapsedQuestionIds,
  type ResetCollapsedQuestionsOptions,
  resetCollapsedQuestions as clearPendingCollapsed,
  setCollapsedQuestionsResetListener,
  setQuestionCollapsed as writePendingCollapsed,
} from "../../lib/collapsed-questions";
import { pruneCollapsedQuestions, type SettledQuestion } from "../../lib/pending-question";
import { STORAGE_KEYS } from "../../lib/storage-keys";

const COLLAPSED_QUESTIONS_KEY = STORAGE_KEYS.COLLAPSED_QUESTIONS;
const collapsedQuestionVersion = signal(0);
let hydrationEpoch = 0;
let hydrated = false;
const touchedBeforeHydration = new Set<string>();

function persistCollapsedQuestions(): void {
  const ids = getCollapsedQuestionIds();
  if (ids.length === 0) {
    void Storage.removeItem(COLLAPSED_QUESTIONS_KEY).catch(() => {});
    return;
  }
  void Storage.setItem(COLLAPSED_QUESTIONS_KEY, JSON.stringify(ids)).catch(() => {});
}

setCollapsedQuestionsResetListener((options?: ResetCollapsedQuestionsOptions) => {
  hydrationEpoch += 1;
  hydrated = false;
  touchedBeforeHydration.clear();
  collapsedQuestionVersion.update((v) => v + 1);
  if (!options?.keepStorage) {
    void Storage.removeItem(COLLAPSED_QUESTIONS_KEY).catch(() => {});
  }
});

export function isQuestionCollapsed(requestId: string): boolean {
  collapsedQuestionVersion();
  return readPendingCollapsed(requestId);
}

export function setQuestionCollapsed(requestId: string, collapsed: boolean): void {
  const trimmed = requestId.trim();
  if (!trimmed) return;
  if (!hydrated) touchedBeforeHydration.add(trimmed);
  writePendingCollapsed(trimmed, collapsed);
  persistCollapsedQuestions();
  collapsedQuestionVersion.update((v) => v + 1);
}

export function clearCollapsedQuestion(requestId: string): void {
  setQuestionCollapsed(requestId, false);
}

export function resetCollapsedQuestionsState(options?: ResetCollapsedQuestionsOptions): void {
  clearPendingCollapsed(options);
}

export async function loadCollapsedQuestions(): Promise<void> {
  const epoch = hydrationEpoch;
  const raw = await Storage.getItem(COLLAPSED_QUESTIONS_KEY).catch(() => null);
  if (epoch !== hydrationEpoch) return;
  const parsed = parseCollapsedQuestionIds(raw);
  const changed = hydrateCollapsedQuestions(parsed, touchedBeforeHydration);
  hydrated = true;
  touchedBeforeHydration.clear();
  if (changed) {
    collapsedQuestionVersion.update((v) => v + 1);
  }
}

export function pruneCollapsedQuestionsForSnapshot(
  messages: readonly CairnMessage[],
  settled: ReadonlyMap<string, SettledQuestion>,
  bootstrap?: CairnBootstrap | null,
): void {
  if (pruneCollapsedQuestions(messages, settled, bootstrap)) {
    persistCollapsedQuestions();
    collapsedQuestionVersion.update((v) => v + 1);
  }
}
