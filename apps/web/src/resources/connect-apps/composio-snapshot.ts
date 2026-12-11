import type { ComposioCatalogSnapshot, ComposioSnapshotToolkit } from '@cairn/shared';
import { useEffect, useState } from 'react';

const TOOLKITS_URL = '/data/composio/toolkits.json';

let cachedToolkits: readonly ComposioSnapshotToolkit[] | null = null;
let inflightLoad: Promise<{
  toolkits: readonly ComposioSnapshotToolkit[];
  failed: boolean;
}> | null = null;

async function fetchComposioSnapshot(): Promise<{
  toolkits: readonly ComposioSnapshotToolkit[];
  failed: boolean;
}> {
  if (cachedToolkits !== null) return { toolkits: cachedToolkits, failed: false };
  if (inflightLoad !== null) return inflightLoad;
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return { toolkits: [], failed: false };
  }
  inflightLoad = fetch(TOOLKITS_URL)
    .then(async (res) => {
      if (!res.ok) {
        return { toolkits: [] as readonly ComposioSnapshotToolkit[], failed: true };
      }
      const snapshot = (await res.json()) as ComposioCatalogSnapshot;
      cachedToolkits = Array.isArray(snapshot?.toolkits) ? snapshot.toolkits : [];
      return { toolkits: cachedToolkits, failed: false };
    })
    .catch(() => ({ toolkits: [] as readonly ComposioSnapshotToolkit[], failed: true }))
    .finally(() => {
      inflightLoad = null;
    });
  return inflightLoad;
}

/** Lazy-load the public Composio toolkit snapshot once per session. */
export async function loadComposioSnapshot(): Promise<readonly ComposioSnapshotToolkit[]> {
  const result = await fetchComposioSnapshot();
  return result.toolkits;
}

/** Subscribe to the lazy-loaded Composio toolkit snapshot. */
export function useComposioSnapshot(): {
  toolkits: readonly ComposioSnapshotToolkit[];
  loading: boolean;
  error: boolean;
  retry: () => void;
} {
  const [toolkits, setToolkits] = useState<readonly ComposioSnapshotToolkit[]>(
    () => cachedToolkits ?? [],
  );
  const [loading, setLoading] = useState(() => cachedToolkits === null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (cachedToolkits !== null) {
      setToolkits(cachedToolkits);
      setLoading(false);
      setError(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(false);
    void fetchComposioSnapshot().then((result) => {
      if (!active) return;
      setToolkits(result.toolkits);
      setError(result.failed);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [attempt]);

  const retry = () => {
    setAttempt((n) => n + 1);
  };

  return { toolkits, loading, error, retry };
}
