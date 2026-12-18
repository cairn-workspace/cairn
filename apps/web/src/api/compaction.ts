import type {
  CompactionSummaryLiveTask,
  CompactionSummaryResponse,
  CompactionSummaryView,
} from '@cairn/shared';
import type { OarContextBreakdown } from '../oar/api.js';
import { api } from './client.js';

export type { CompactionSummaryLiveTask, CompactionSummaryResponse, CompactionSummaryView };

export async function fetchCompactionSummary(input: {
  teamId: string;
  threadId: string;
  markerId: string;
  signal?: AbortSignal;
}): Promise<CompactionSummaryResponse> {
  const path = [
    '/api/teams',
    encodeURIComponent(input.teamId),
    'chief',
    'threads',
    encodeURIComponent(input.threadId),
    'compactions',
    encodeURIComponent(input.markerId),
  ].join('/');
  return api.get<CompactionSummaryResponse>(path, input.signal);
}

const CONTEXT_BREAKDOWN_SUFFIX = '/context-breakdown';

export async function fetchChiefContextBreakdown(input: {
  teamId: string;
  threadId: string;
}): Promise<OarContextBreakdown | null> {
  const path = `/api/teams/${encodeURIComponent(input.teamId)}/chief/threads/${encodeURIComponent(input.threadId)}${CONTEXT_BREAKDOWN_SUFFIX}`;
  const res = await api.get<{ breakdown?: OarContextBreakdown | null }>(path);
  return res.breakdown ?? null;
}
