import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client.js';
import type { DesktopHostBridge, DiscoveredLanHost } from '../desktop-shell.js';

export type { DiscoveredLanHost };

interface LanHostsResponse {
  hosts: DiscoveredLanHost[];
  selfInstanceId?: string | null;
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.trim().replace(/\/+$/, '').toLowerCase() || null;
  }
}

export function deduplicateLanHosts(
  lanHosts: readonly DiscoveredLanHost[],
  options?: {
    existingInstanceIds?: Iterable<string>;
    existingOrigins?: Iterable<string | null | undefined>;
    existingHostNames?: Iterable<string>;
  },
): DiscoveredLanHost[] {
  const excludedIds = new Set<string>();
  for (const id of options?.existingInstanceIds ?? []) {
    const trimmed = id.trim();
    if (trimmed) excludedIds.add(trimmed);
  }

  const excludedOrigins = new Set<string>();
  for (const raw of options?.existingOrigins ?? []) {
    const normalized = normalizeOrigin(raw);
    if (normalized) excludedOrigins.add(normalized);
  }

  const excludedNames = new Set<string>();
  for (const name of options?.existingHostNames ?? []) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) excludedNames.add(trimmed);
  }

  const seenIds = new Set<string>();
  const result: DiscoveredLanHost[] = [];
  for (const host of lanHosts) {
    const id = host.instanceId.trim();
    if (!id || excludedIds.has(id) || seenIds.has(id)) continue;
    const origin = normalizeOrigin(host.url);
    if (origin && excludedOrigins.has(origin)) continue;
    const lowerName = host.hostName.trim().toLowerCase();
    if (lowerName && excludedNames.has(lowerName)) continue;
    seenIds.add(id);
    result.push(host);
  }
  return result;
}

export function useLanDiscovery(options: {
  enabled: boolean;
  bridge?: DesktopHostBridge | null;
  live?: boolean;
}): {
  hosts: DiscoveredLanHost[];
  loading: boolean;
  refresh: () => void;
} {
  const { enabled, bridge, live = false } = options;
  const [hosts, setHosts] = useState<DiscoveredLanHost[]>([]);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  const refresh = useCallback(() => {
    setNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const load = async () => {
      setLoading(true);
      try {
        if (typeof bridge?.discoverLanHosts === 'function') {
          const discovered = await bridge.discoverLanHosts(1200);
          if (!cancelled && Array.isArray(discovered)) {
            setHosts(deduplicateLanHosts(discovered));
          }
          return;
        }
        if (live) {
          const data = await api.get<LanHostsResponse>('/api/remote/lan/hosts');
          if (!cancelled && Array.isArray(data?.hosts)) {
            setHosts(
              deduplicateLanHosts(data.hosts, {
                existingInstanceIds: data.selfInstanceId ? [data.selfInstanceId] : [],
              }),
            );
          }
        }
      } catch {
        if (!cancelled) setHosts([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [enabled, bridge, live, nonce]);

  return { hosts, loading, refresh };
}
