import type { SubscriptionQuota, SubscriptionQuotaBalance } from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from './client.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 8_640_000_000_000_000
  );
}

function isCountPair(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.runs === 'number' &&
    Number.isSafeInteger(value.runs) &&
    value.runs >= 0 &&
    typeof value.limited === 'number' &&
    Number.isSafeInteger(value.limited) &&
    value.limited >= 0 &&
    value.limited <= value.runs
  );
}

function balanceOf(value: unknown): SubscriptionQuotaBalance | null {
  if (!isRecord(value)) return null;
  if (typeof value.currency !== 'string' || value.currency.trim() === '') return null;
  if (typeof value.total !== 'number' || !Number.isFinite(value.total)) return null;
  return { currency: value.currency, total: value.total };
}

export function parseSubscriptionQuota(value: unknown): SubscriptionQuota {
  if (!isRecord(value) || !Array.isArray(value.windows) || !isRecord(value.activity))
    throw new Error('Invalid subscription quota response');
  const windowsOk = value.windows.every(
    (window: unknown) =>
      isRecord(window) &&
      typeof window.name === 'string' &&
      window.name.trim().length > 0 &&
      typeof window.utilization === 'number' &&
      Number.isFinite(window.utilization) &&
      window.utilization >= 0 &&
      isTimestamp(window.observedAt) &&
      (window.resetsAt === null || isTimestamp(window.resetsAt)),
  );
  const activityOk =
    isCountPair(value.activity.fiveHour) &&
    isCountPair(value.activity.sevenDay) &&
    (value.activity.resetsAt === null || isTimestamp(value.activity.resetsAt));
  if (!windowsOk || !activityOk) throw new Error('Invalid subscription quota response');
  const windows = value.windows as SubscriptionQuota['windows'];
  const balances = Array.isArray(value.balances)
    ? value.balances.map(balanceOf).filter((balance) => balance !== null)
    : [];
  const quotaStatus =
    value.quotaStatus === 'available' || value.quotaStatus === 'unavailable'
      ? value.quotaStatus
      : undefined;
  const account =
    isRecord(value.account) &&
    typeof value.account.id === 'string' &&
    typeof value.account.label === 'string' &&
    typeof value.account.state === 'string'
      ? {
          id: value.account.id,
          label: value.account.label,
          ...(typeof value.account.email === 'string' ? { email: value.account.email } : {}),
          ...(typeof value.account.identity === 'string'
            ? { identity: value.account.identity }
            : {}),
          ...(typeof value.account.plan === 'string' ? { plan: value.account.plan } : {}),
          state: value.account.state,
          ...(typeof value.account.machineId === 'string'
            ? { machineId: value.account.machineId }
            : {}),
          ...(typeof value.account.machineName === 'string'
            ? { machineName: value.account.machineName }
            : {}),
        }
      : undefined;
  return {
    ...(quotaStatus !== undefined ? { quotaStatus } : {}),
    ...(account !== undefined ? { account } : {}),
    source:
      value.source === 'vendor' || value.source === 'cairn'
        ? value.source
        : windows.length > 0 || balances.length > 0
          ? 'vendor'
          : 'cairn',
    windows,
    balances,
    activity: value.activity as SubscriptionQuota['activity'],
  };
}

export function useSubscriptionQuota(
  teamId: string,
  kind: string,
  id: string,
  revision: string | number | null,
) {
  return useQuery({
    queryKey: ['subscriptionQuota', teamId, kind, id, revision],
    queryFn: async ({ signal }) => {
      const data = await api.get<unknown>(
        `/api/teams/${encodeURIComponent(teamId)}/subscription-quota/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`,
        signal,
      );
      return parseSubscriptionQuota(data);
    },
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
