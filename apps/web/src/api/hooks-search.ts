import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { rpcClient, unwrapRpc } from './rpc.js';

function useDebouncedValue(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export function useSearchResults(query: string, enabled: boolean, teamId?: string) {
  const debounced = useDebouncedValue(query, 250);
  const trimmed = debounced.trim();
  const pending = enabled && query.trim() !== '' && query.trim() !== trimmed;
  const result = useQuery({
    queryKey: ['search', teamId ?? null, trimmed],
    queryFn: ({ signal }) =>
      unwrapRpc(rpcClient.api.search.$get({ query: { q: trimmed } }, { init: { signal } })),
    enabled: enabled && trimmed !== '',
  });
  return {
    ...result,
    isFetching: result.isFetching || pending,
    settledQuery: result.data !== undefined && !result.isError ? trimmed : undefined,
  };
}
