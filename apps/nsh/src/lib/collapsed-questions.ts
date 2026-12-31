export const MAX_COLLAPSED_QUESTIONS = 100;

export interface ResetCollapsedQuestionsOptions {
  keepStorage?: boolean;
}

const collapsedQuestions = new Map<string, boolean>();
let resetListener: ((options?: ResetCollapsedQuestionsOptions) => void) | null = null;

function capCollapsedQuestions(): void {
  while (collapsedQuestions.size > MAX_COLLAPSED_QUESTIONS) {
    const oldest = collapsedQuestions.keys().next().value;
    if (oldest === undefined) break;
    collapsedQuestions.delete(oldest);
  }
}

export function setCollapsedQuestionsResetListener(
  listener: ((options?: ResetCollapsedQuestionsOptions) => void) | null,
): void {
  resetListener = listener;
}

export function parseCollapsedQuestionIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ordered = new Map<string, boolean>();
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      ordered.delete(trimmed);
      ordered.set(trimmed, true);
    }
    const ids = Array.from(ordered.keys());
    return ids.length > MAX_COLLAPSED_QUESTIONS ? ids.slice(-MAX_COLLAPSED_QUESTIONS) : ids;
  } catch {
    return [];
  }
}

export function getCollapsedQuestionIds(): string[] {
  return Array.from(collapsedQuestions.keys());
}

export function isQuestionCollapsed(requestId: string): boolean {
  return collapsedQuestions.get(requestId.trim()) === true;
}

export function setQuestionCollapsed(requestId: string, next: boolean): boolean {
  const id = requestId.trim();
  if (!id) return false;
  if (next) {
    const had = collapsedQuestions.has(id);
    collapsedQuestions.delete(id);
    collapsedQuestions.set(id, true);
    capCollapsedQuestions();
    return !had;
  }
  return collapsedQuestions.delete(id);
}

export function hydrateCollapsedQuestions(
  ids: readonly string[],
  skipIds?: ReadonlySet<string>,
): boolean {
  const before = getCollapsedQuestionIds();
  const merged = new Map<string, boolean>();
  for (const rawId of ids) {
    const id = rawId.trim();
    if (!id || skipIds?.has(id)) continue;
    merged.delete(id);
    merged.set(id, true);
  }
  for (const existing of before) {
    merged.delete(existing);
    merged.set(existing, true);
  }
  collapsedQuestions.clear();
  for (const id of merged.keys()) {
    collapsedQuestions.set(id, true);
  }
  capCollapsedQuestions();
  const after = getCollapsedQuestionIds();
  if (after.length !== before.length) return true;
  for (let i = 0; i < after.length; i += 1) {
    if (after[i] !== before[i]) return true;
  }
  return false;
}

export function pruneCollapsedQuestionIds(
  settledIds: ReadonlySet<string>,
  authoritativeLiveIds?: ReadonlySet<string>,
): boolean {
  if (collapsedQuestions.size === 0) return false;
  let removed = false;
  for (const id of Array.from(collapsedQuestions.keys())) {
    if (settledIds.has(id) || (authoritativeLiveIds !== undefined && !authoritativeLiveIds.has(id))) {
      collapsedQuestions.delete(id);
      removed = true;
    }
  }
  return removed;
}

export function resetCollapsedQuestions(options?: ResetCollapsedQuestionsOptions): void {
  collapsedQuestions.clear();
  resetListener?.(options);
}
