import { signal, Storage } from "nsh";
import { STORAGE_KEYS } from "./storage-keys";

export const VOICE_VOCAB_KEY = STORAGE_KEYS.VOICE_LEARNED_VOCAB;

export interface VoiceVocabState {
  autoLearn: boolean;
  learned: string[];
}

export const DEFAULT_VOICE_VOCAB: VoiceVocabState = {
  autoLearn: true,
  learned: [],
};

const MAX_LEARNED_WORDS = 128;
const TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9._:/+-]{1,48}|[\u4e00-\u9fa5]{2,12}/g;
const LATIN_TERM_RE = /[A-Za-z]/;
const COMMON_LOWER = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "have",
  "will",
  "can",
  "are",
  "not",
  "but",
  "all",
  "run",
  "set",
  "get",
  "fix",
  "add",
  "new",
  "old",
  "test",
  "main",
]);

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_LEARNED_WORDS) break;
  }
  return out;
}

export function mergeVocabLists(...lists: readonly (readonly string[])[]): string[] {
  const combined: string[] = [];
  for (const list of lists) {
    for (const item of list) combined.push(item);
  }
  return dedupe(combined);
}

export function parseVoiceVocab(raw: string | null): VoiceVocabState {
  if (!raw) return { autoLearn: true, learned: [] };
  try {
    const data = JSON.parse(raw) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return { autoLearn: true, learned: [] };
    const autoLearn = typeof data.autoLearn === "boolean" ? data.autoLearn : true;
    const learned = Array.isArray(data.learned)
      ? dedupe(data.learned.filter((v): v is string => typeof v === "string"))
      : [];
    return { autoLearn, learned };
  } catch {
    return { autoLearn: true, learned: [] };
  }
}

export function extractLearnedCorrections(beforeVoiceText: string, finalSentText: string): string[] {
  const before = beforeVoiceText.trim();
  const after = finalSentText.trim();
  if (!before || !after || before === after) return [];
  const beforeTokens = new Set(before.match(TOKEN_RE) ?? []);
  const afterTokens = after.match(TOKEN_RE) ?? [];
  const added: string[] = [];
  for (const token of afterTokens) {
    const lower = token.toLowerCase();
    if (beforeTokens.has(token)) continue;
    if (!LATIN_TERM_RE.test(token)) continue;
    if (COMMON_LOWER.has(lower)) continue;
    const hasSpecial = /[A-Z0-9._:/+-]/.test(token);
    if (!hasSpecial && token.length < 4) continue;
    added.push(token);
  }
  return dedupe(added);
}

export const voiceVocabState = signal<VoiceVocabState>({ ...DEFAULT_VOICE_VOCAB });

function persistVocab(next: VoiceVocabState): void {
  voiceVocabState.set(next);
  void Storage.setItem(VOICE_VOCAB_KEY, JSON.stringify(next)).catch(() => {});
}

export async function loadVoiceVocab(): Promise<void> {
  const raw = await Storage.getItem(VOICE_VOCAB_KEY).catch(() => null);
  voiceVocabState.set(parseVoiceVocab(raw));
}

export function setAutoLearnVocab(autoLearn: boolean): void {
  persistVocab({ ...voiceVocabState(), autoLearn });
}

export function addLearnedWord(raw: string): boolean {
  const word = raw.trim();
  if (!word) return false;
  const current = voiceVocabState();
  const nextLearned = dedupe([word, ...current.learned]);
  if (nextLearned.length === current.learned.length) return false;
  persistVocab({ ...current, learned: nextLearned });
  return true;
}

export function removeLearnedWord(word: string): void {
  const key = word.trim().toLowerCase();
  const current = voiceVocabState();
  persistVocab({
    ...current,
    learned: current.learned.filter((w) => w.toLowerCase() !== key),
  });
}

export function learnCorrections(beforeVoiceText: string, finalSentText: string): string[] {
  const current = voiceVocabState();
  if (!current.autoLearn) return [];
  const corrections = extractLearnedCorrections(beforeVoiceText, finalSentText);
  if (corrections.length === 0) return [];
  const nextLearned = mergeVocabLists(corrections, current.learned);
  persistVocab({ ...current, learned: nextLearned });
  return corrections;
}
