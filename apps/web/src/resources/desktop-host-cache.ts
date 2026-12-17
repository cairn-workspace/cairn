import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type {
  DesktopHostBridge,
  DesktopHostStatus,
  DesktopMacosUnlockBridge,
  DesktopMacosUnlockStatus,
} from '../desktop-shell.js';

interface CacheEntry<T> {
  value: T | null;
  loaded: boolean;
  generation: number;
  inflight: Promise<T | null> | null;
  listeners: Set<() => void>;
}

const serverSnapshot = () => null;

function createBridgeCache<B extends object, T>(fetchValue: (bridge: B) => Promise<T | null>) {
  const entries = new WeakMap<B, CacheEntry<T>>();

  const entryOf = (bridge: B): CacheEntry<T> => {
    let entry = entries.get(bridge);
    if (entry === undefined) {
      entry = { value: null, loaded: false, generation: 0, inflight: null, listeners: new Set() };
      entries.set(bridge, entry);
    }
    return entry;
  };

  const notify = (entry: CacheEntry<T>): void => {
    for (const listener of entry.listeners) listener();
  };

  const load = (bridge: B | null, force = false): Promise<T | null> => {
    if (bridge === null) return Promise.resolve(null);
    const entry = entryOf(bridge);
    if (!force && entry.loaded) return Promise.resolve(entry.value);
    if (!force && entry.inflight !== null) return entry.inflight;
    entry.generation += 1;
    entry.inflight = null;
    const generation = entry.generation;
    let raw: Promise<T | null>;
    try {
      raw = fetchValue(bridge);
    } catch (error) {
      console.debug('cairn: desktop bridge status unavailable', error);
      if (entry.generation === generation) {
        entry.value = null;
        entry.loaded = false;
        entry.inflight = null;
        notify(entry);
      }
      return Promise.resolve(null);
    }
    const request = raw.then(
      (next) => {
        if (entry.generation !== generation) return entry.value;
        const resolved = next ?? null;
        entry.value = resolved;
        entry.loaded = true;
        entry.inflight = null;
        notify(entry);
        return resolved;
      },
      (error: unknown) => {
        if (entry.generation !== generation) return entry.value;
        console.debug('cairn: desktop bridge status unavailable', error);
        entry.value = null;
        entry.loaded = false;
        entry.inflight = null;
        notify(entry);
        return null;
      },
    );
    entry.inflight = request;
    return request;
  };

  const write = (bridge: B | null, value: T | null): void => {
    if (bridge === null) return;
    const entry = entryOf(bridge);
    entry.generation += 1;
    entry.inflight = null;
    entry.value = value;
    entry.loaded = true;
    notify(entry);
  };

  const invalidate = (bridge: B | null): void => {
    if (bridge === null) return;
    const entry = entries.get(bridge);
    if (entry === undefined) return;
    entry.generation += 1;
    entry.inflight = null;
    entry.loaded = false;
  };

  const subscribeEntry = (bridge: B | null, listener: () => void): (() => void) => {
    if (bridge === null) return () => {};
    const entry = entryOf(bridge);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  };

  const read = (bridge: B | null): T | null => {
    if (bridge === null) return null;
    return entries.get(bridge)?.value ?? null;
  };

  const useCached = (bridge: B | null): T | null => {
    const subscribe = useCallback(
      (listener: () => void) => subscribeEntry(bridge, listener),
      [bridge],
    );
    const getSnapshot = useCallback(() => read(bridge), [bridge]);
    const value = useSyncExternalStore(subscribe, getSnapshot, serverSnapshot);
    useEffect(() => {
      if (bridge !== null) void load(bridge);
    }, [bridge]);
    return value;
  };

  return { load, write, invalidate, useCached };
}

const hostStatusCache = createBridgeCache<DesktopHostBridge, DesktopHostStatus>((bridge) =>
  bridge.status(),
);

const macosUnlockStatusCache = createBridgeCache<
  DesktopMacosUnlockBridge,
  DesktopMacosUnlockStatus
>((bridge) => bridge.status());

export function useCachedHostStatus(bridge: DesktopHostBridge | null): DesktopHostStatus | null {
  return hostStatusCache.useCached(bridge);
}

export function loadCachedHostStatus(
  bridge: DesktopHostBridge | null,
  force?: boolean,
): Promise<DesktopHostStatus | null> {
  return hostStatusCache.load(bridge, force);
}

export function writeCachedHostStatus(
  bridge: DesktopHostBridge | null,
  value: DesktopHostStatus | null,
): void {
  hostStatusCache.write(bridge, value);
}

export function invalidateCachedHostStatus(bridge: DesktopHostBridge | null): void {
  hostStatusCache.invalidate(bridge);
}

export function useCachedMacosUnlockStatus(
  bridge: DesktopMacosUnlockBridge | null,
): DesktopMacosUnlockStatus | null {
  return macosUnlockStatusCache.useCached(bridge);
}

export function loadCachedMacosUnlockStatus(
  bridge: DesktopMacosUnlockBridge | null,
  force?: boolean,
): Promise<DesktopMacosUnlockStatus | null> {
  return macosUnlockStatusCache.load(bridge, force);
}

export function writeCachedMacosUnlockStatus(
  bridge: DesktopMacosUnlockBridge | null,
  value: DesktopMacosUnlockStatus | null,
): void {
  macosUnlockStatusCache.write(bridge, value);
}
