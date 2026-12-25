export interface MemoryPromptEntry {
  title: string;
  content: string;
}

interface SessionMemorySnapshot {
  frozenAt: number;
  entries: MemoryPromptEntry[];
  /** What the session has been told so far; starts as the open-time prompt, advances on delivery. */
  delivered: Map<string, string>;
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

function fingerprintsOf(entries: readonly MemoryPromptEntry[]): Map<string, string> {
  return new Map(entries.map((e) => [e.title, fingerprintOf(e)]));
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
  const snapshot: SessionMemorySnapshot = {
    frozenAt: now,
    entries: cloned,
    delivered: fingerprintsOf(cloned),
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
  const currentTitles = new Set<string>();
  for (const entry of currentEntries) {
    currentTitles.add(entry.title);
    if (existing.delivered.get(entry.title) !== fingerprintOf(entry)) {
      tailEntries.push({ title: entry.title, content: entry.content });
    }
  }
  // An entry the session was told about that is now deleted or empty is a change too.
  for (const title of existing.delivered.keys()) {
    if (!currentTitles.has(title)) tailEntries.push({ title, content: '' });
  }
  return {
    prefixEntries: existing.entries,
    tailEntries,
    frozen: true,
  };
}

/**
 * Record that the session has now been told `entries`, so the next turn only
 * carries what changed after this point.
 */
export function markSessionMemoryDelivered(
  sessionKey: string,
  entries: readonly MemoryPromptEntry[],
  scope: object = DEFAULT_CACHE_SCOPE,
): void {
  const existing = prefixesFor(scope).get(sessionKey);
  if (existing !== undefined) existing.delivered = fingerprintsOf(entries);
}

export function promoteSessionMemoryPrefix(
  fromSessionKey: string,
  toSessionKey: string,
  scope: object = DEFAULT_CACHE_SCOPE,
): boolean {
  const sessionPrefixes = prefixesFor(scope);
  const snapshot = sessionPrefixes.get(fromSessionKey);
  if (snapshot === undefined) {
    return false;
  }
  sessionPrefixes.delete(fromSessionKey);
  sessionPrefixes.set(toSessionKey, snapshot);
  return true;
}

/**
 * Reset delivered tracking back to the session's frozen open-time prefix so
 * mid-session additions, edits, or deletions summarized away by native
 * compaction are re-delivered on the next turn without altering the prefix.
 */
export function resetSessionMemoryDelivered(
  sessionKey: string,
  scope: object = DEFAULT_CACHE_SCOPE,
): void {
  const existing = prefixesFor(scope).get(sessionKey);
  if (existing !== undefined) {
    existing.delivered = fingerprintsOf(existing.entries);
  }
}

export function clearSessionMemoryPrefix(
  sessionKey: string,
  scope: object = DEFAULT_CACHE_SCOPE,
): void {
  prefixesFor(scope).delete(sessionKey);
}
