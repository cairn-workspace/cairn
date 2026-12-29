import { signal, untracked } from "nsh";

export interface LiveDraftEntry {
  readonly content: string;
  readonly source: symbol;
}

const DEFAULT_SOURCE = Symbol("default-draft-source");

export const liveDraftByScope = signal<Readonly<Record<string, LiveDraftEntry>>>({});

export function getLiveDraft(scope: string): string | undefined {
  return liveDraftByScope()[scope]?.content;
}

export function setLiveDraft(scope: string, content: string, source: symbol = DEFAULT_SOURCE): void {
  const current = untracked(liveDraftByScope);
  const existing = current[scope];
  if (existing && existing.content === content && existing.source === source) return;
  liveDraftByScope.set({ ...current, [scope]: { content, source } });
}

export function clearLiveDraft(scope: string, source: symbol = DEFAULT_SOURCE): void {
  setLiveDraft(scope, "", source);
}

export function resetLiveDrafts(): void {
  liveDraftByScope.set({});
}
