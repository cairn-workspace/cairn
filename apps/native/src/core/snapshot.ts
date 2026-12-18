import type { SnapshotKey } from './invalidation.js';

export interface SnapshotState<T> {
  value: T | null;
  stale: ReadonlySet<SnapshotKey>;
  version: number;
}

export interface SnapshotStore<T> {
  get(): SnapshotState<T>;
  hydrate(value: T): void;
  markStale(keys: readonly SnapshotKey[]): void;
  clearStale(keys: readonly SnapshotKey[]): void;
  subscribe(listener: () => void): () => void;
}

export function createSnapshotStore<T>(): SnapshotStore<T> {
  let state: SnapshotState<T> = { value: null, stale: new Set(), version: 0 };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: () => state,
    hydrate(value) {
      state = { value, stale: new Set(), version: state.version + 1 };
      emit();
    },
    markStale(keys) {
      if (keys.length === 0) return;
      const next = new Set(state.stale);
      let changed = false;
      for (const key of keys) {
        if (!next.has(key)) {
          next.add(key);
          changed = true;
        }
      }
      if (!changed) return;
      state = { ...state, stale: next, version: state.version + 1 };
      emit();
    },
    clearStale(keys) {
      const next = new Set(state.stale);
      let changed = false;
      for (const key of keys) changed = next.delete(key) || changed;
      if (!changed) return;
      state = { ...state, stale: next, version: state.version + 1 };
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
