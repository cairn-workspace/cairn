import type { OarContextBreakdown, SideQuestionResult } from '../oar/api.js';
import { api } from './client.js';

export interface CompactionSegmentMessage {
  id: string;
  role: string;
  text: string;
  createdAt: number;
}

export interface CompactionSegmentPage {
  messages: CompactionSegmentMessage[];
  truncated: boolean;
  nextBefore: string | null;
}

export async function fetchCompactionSegment(input: {
  teamId: string;
  threadId: string;
  markerId: string;
  before?: string;
}): Promise<CompactionSegmentPage> {
  const path = [
    '/api/teams',
    encodeURIComponent(input.teamId),
    'chief',
    'threads',
    encodeURIComponent(input.threadId),
    'compactions',
    encodeURIComponent(input.markerId),
  ].join('/');
  return api.get<CompactionSegmentPage>(
    input.before === undefined ? path : `${path}?before=${encodeURIComponent(input.before)}`,
  );
}

export async function compactChiefThread(input: {
  teamId: string;
  threadId: string;
}): Promise<{ ok: boolean; route?: string; reason?: string }> {
  const path = `/api/teams/${encodeURIComponent(input.teamId)}/chief/threads/${encodeURIComponent(input.threadId)}/compact`;
  return api.post<{ ok: boolean; route?: string; reason?: string }>(path, {});
}

export async function fetchChiefContextBreakdown(input: {
  teamId: string;
  threadId: string;
}): Promise<OarContextBreakdown | null> {
  const path = `/api/teams/${encodeURIComponent(input.teamId)}/chief/threads/${encodeURIComponent(input.threadId)}/context-breakdown`;
  const res = await api.get<{ breakdown?: OarContextBreakdown | null }>(path);
  return res.breakdown ?? null;
}

export async function askChiefSideQuestion(input: {
  teamId: string;
  threadId: string;
  question: string;
  model?: string;
}): Promise<SideQuestionResult> {
  const path = `/api/teams/${encodeURIComponent(input.teamId)}/chief/threads/${encodeURIComponent(input.threadId)}/side-question`;
  return api.post<SideQuestionResult>(path, {
    question: input.question,
    ...(input.model !== undefined ? { model: input.model } : {}),
  });
}
