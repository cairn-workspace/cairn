import type { ChiefGetResponse } from '@cairn/shared';
import { threadModel } from '../conversations/conversation-model.js';
import type { TeamRoutingSnapshot } from '../providers/routing-rules.js';
import { type ChiefDeps, getChiefEnvelope, getChiefThread } from './service.js';

export function chiefThreadEnvelope(
  svc: ChiefDeps,
  teamId: string,
  threadId: string | undefined,
  snapshot?: TeamRoutingSnapshot,
): ChiefGetResponse {
  const thread = threadId === undefined ? undefined : getChiefThread(svc, threadId);
  return {
    ...getChiefEnvelope(svc, teamId, threadId, snapshot),
    conversationModel: thread === undefined ? null : threadModel(svc.db, teamId, thread, snapshot),
  };
}
