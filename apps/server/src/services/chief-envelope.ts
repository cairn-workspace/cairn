import type { ChiefGetResponse } from '@cairn/shared';
import { type ChiefDeps, getChiefEnvelope, getChiefThread } from './chief.js';
import { threadModel } from './conversation-model.js';
import type { TeamRoutingSnapshot } from './routing-rules.js';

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
