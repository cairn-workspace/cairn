export interface MemoryPromptEntry {
  title: string;
  content: string;
}

interface SessionMemorySnapshot {
  frozenAt: number;
  entries: MemoryPromptEntry[];
  fingerprints: Map<string, string>;
}

const DEFAULT_CACHE_SCOPE = {};
const scopedSessionPrefixes = new WeakMap<object, Map<string, SessionMemorySnapshot>>();

function prefixesFor(scope: object): Map<string, SessionMemorySnapshot> {
  let map = scopedSessionPrefixes.get(scope);
  if (map === undefined) {
    map = new Map();
    scopedSessionPrefixes.set(scope, map);
  }
  return map;
}

function fingerprintOf(entry: MemoryPromptEntry): string {
  return `${entry.title}\0${entry.content}`;
}

/**
 * Freeze the initial memory prefix snapshot for a session so Anthropic/OpenAI
 * Prompt Cache prefixes remain byte-identical across turns (eta#1259).
 */
export function freezeSessionMemoryPrefix(
  sessionKey: string,
  entries: readonly MemoryPromptEntry[],
  now: number = Date.now(),
  scope: object = DEFAULT_CACHE_SCOPE,
): SessionMemorySnapshot {
  const sessionPrefixes = prefixesFor(scope);
  const existing = sessionPrefixes.get(sessionKey);
  if (existing !== undefined) return existing;
  const cloned = entries.map((e) => ({ title: e.title, content: e.content }));
  const fingerprints = new Map<string, string>();
  for (const entry of cloned) {
    fingerprints.set(entry.title, fingerprintOf(entry));
  }
  const snapshot: SessionMemorySnapshot = {
    frozenAt: now,
    entries: cloned,
    fingerprints,
  };
  sessionPrefixes.set(sessionKey, snapshot);
  return snapshot;
}

/**
 * Return the frozen session-start prefix entries unchanged, plus any mid-session
 * additions or updates as tail entries to append after the prefix.
 */
export function resolveSessionMemoryPrompt(
  sessionKey: string,
  currentEntries: readonly MemoryPromptEntry[],
  now: number = Date.now(),
  scope: object = DEFAULT_CACHE_SCOPE,
): {
  prefixEntries: readonly MemoryPromptEntry[];
  tailEntries: readonly MemoryPromptEntry[];
  frozen: boolean;
} {
  const sessionPrefixes = prefixesFor(scope);
  const existing = sessionPrefixes.get(sessionKey);
  if (existing === undefined) {
    const frozen = freezeSessionMemoryPrefix(sessionKey, currentEntries, now, scope);
    return {
      prefixEntries: frozen.entries,
      tailEntries: [],
      frozen: false,
    };
  }
  const tailEntries: MemoryPromptEntry[] = [];
  for (const entry of currentEntries) {
    const prev = existing.fingerprints.get(entry.title);
    if (prev !== fingerprintOf(entry)) {
      tailEntries.push({ title: entry.title, content: entry.content });
    }
  }
  return {
    prefixEntries: existing.entries,
    tailEntries,
    frozen: true,
  };
}

export function clearSessionMemoryPrefix(
  sessionKey: string,
  scope: object = DEFAULT_CACHE_SCOPE,
): void {
  prefixesFor(scope).delete(sessionKey);
}
