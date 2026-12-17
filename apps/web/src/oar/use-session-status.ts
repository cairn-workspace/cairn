import type { OarSessionStatus } from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import { useLiveData } from '../api/provider.js';
import { oarSessionQuery } from '../api/runner-accounts.js';

export function useOarSessionStatus(sessionId: string | null): OarSessionStatus | null {
  const { live } = useLiveData();
  const query = useQuery({
    ...oarSessionQuery(sessionId),
    enabled: live && sessionId !== null,
    refetchOnMount: 'always',
  });
  return query.data?.status ?? null;
}
