import { isChannelGreetingPrompt, isChiefConversationId } from '@cairn/shared';
import type { Db } from '../db/client.js';
import { databaseIdentity } from '../db/identity.js';

type StepRow = {
  id: string;
  buildId: string;
  kind: string;
  prompt: string | null;
  claimedAt: number | null;
};

interface RelayResponsivenessState {
  claimedAt: number;
  hasSpoken: boolean;
  lastVisibleAt: number;
  silentToolCalls: number;
  updatedAt: number;
}

const RELAY_STATE_TTL_MS = 6 * 60 * 60 * 1000;

const relayStateByDb = new WeakMap<Db, Map<string, RelayResponsivenessState>>();

function dbStore(db: Db, now: number): Map<string, RelayResponsivenessState> {
  const key = databaseIdentity(db);
  let store = relayStateByDb.get(key);
  if (store === undefined) {
    store = new Map();
    relayStateByDb.set(key, store);
    return store;
  }
  for (const [id, entry] of store) {
    if (now - entry.updatedAt > RELAY_STATE_TTL_MS) store.delete(id);
  }
  return store;
}

function isUserChiefPrompt(prompt: string | null): boolean {
  if (prompt === null) return false;
  if (/^\[wake:\w+\]/.test(prompt)) return false;
  return !isChannelGreetingPrompt(prompt);
}

function isInteractiveRunnerChiefStep(
  _db: Db,
  stepRow: StepRow,
  machineId: string | null,
): boolean {
  if (machineId === null) return false;
  if (stepRow.kind !== 'chief' || !isChiefConversationId(stepRow.buildId)) return false;
  if (!isUserChiefPrompt(stepRow.prompt)) return false;
  return true;
}

function createInitialState(stepRow: StepRow, now: number): RelayResponsivenessState {
  const claimedAt = stepRow.claimedAt ?? now;
  return {
    claimedAt,
    hasSpoken: false,
    lastVisibleAt: claimedAt,
    silentToolCalls: 0,
    updatedAt: now,
  };
}

function getOrHydrateState(db: Db, stepRow: StepRow, now: number): RelayResponsivenessState {
  const store = dbStore(db, now);
  const existing = store.get(stepRow.id);
  if (existing !== undefined && existing.claimedAt === (stepRow.claimedAt ?? existing.claimedAt)) {
    return existing;
  }
  const initial = createInitialState(stepRow, now);
  store.set(stepRow.id, initial);
  return initial;
}

export function trackRelayResponsivenessClaim(
  db: Db,
  stepRow: StepRow,
  machineId: string | null,
  now: number = Date.now(),
): void {
  const store = dbStore(db, now);
  if (!isInteractiveRunnerChiefStep(db, stepRow, machineId)) {
    store.delete(stepRow.id);
    return;
  }
  store.set(stepRow.id, createInitialState(stepRow, now));
}

export function clearRelayResponsiveness(db: Db, stepId: string): void {
  relayStateByDb.get(databaseIdentity(db))?.delete(stepId);
}

export function clearRelayResponsivenessMany(db: Db, stepIds: readonly string[]): void {
  const store = relayStateByDb.get(databaseIdentity(db));
  if (store === undefined) return;
  for (const stepId of stepIds) store.delete(stepId);
}

export function noteRelayVisibleSpeech(
  db: Db,
  stepRow: StepRow,
  machineId: string | null,
  now: number = Date.now(),
): void {
  if (!isInteractiveRunnerChiefStep(db, stepRow, machineId)) return;
  const state = getOrHydrateState(db, stepRow, now);
  state.hasSpoken = true;
  state.silentToolCalls = 0;
  state.lastVisibleAt = now;
  state.updatedAt = now;
}
