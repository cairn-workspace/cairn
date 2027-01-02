import type { ChiefGetResponse, ChiefThread } from '@cairn/shared';
import { and, eq, ne } from 'drizzle-orm';
import {
  coordinatorProfile,
  type TeamRoutingSnapshot,
} from '../../accounts/providers/routing-rules.js';
import { chiefThread } from '../../db/schema.js';
import { threadModel } from '../../runtime/conversations/conversation-model.js';
import { includingArchived } from '../../runtime/tasks/active-records.js';
import { channelUsageSummary, lastTurnContext } from './coordinator-context.js';
import { coordinatorRecordOf, toChiefRecord } from './helpers.js';
import { type ChiefDeps, ensureChief, getChiefEnvelope, getChiefThread } from './service.js';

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

/** A conversation with the model it runs on, so a client can show that model before it asks for anything else. */
export function withThreadModel(
  svc: ChiefDeps,
  teamId: string,
  thread: ChiefThread,
  snapshot?: TeamRoutingSnapshot,
): ChiefThread {
  const row = getChiefThread(svc, thread.id);
  if (row === undefined) return thread;
  return { ...thread, conversationModel: threadModel(svc.db, teamId, row, snapshot) };
}

/**
 * Computes both the team-level `chief` envelope and the global `coordinatorChief`
 * envelope for bootstrap in a single `getChiefEnvelope` pass, avoiding duplicate
 * watch refreshes, orchestration queries, and outage resolution.
 */
export function bootstrapChiefEnvelopes(
  svc: ChiefDeps,
  teamId: string,
  coordinatorThreadId: string | null,
  snapshot?: TeamRoutingSnapshot,
): {
  chief: ChiefGetResponse;
  coordinatorChief: { threadId: string; chief: ChiefGetResponse } | null;
} {
  if (coordinatorThreadId === null) {
    return {
      chief: chiefThreadEnvelope(svc, teamId, undefined, snapshot),
      coordinatorChief: null,
    };
  }
  const coordinatorEnvelope = chiefThreadEnvelope(svc, teamId, coordinatorThreadId, snapshot);
  const chiefRow = ensureChief(svc, teamId);
  const teamAgentRow = coordinatorProfile(svc.db, teamId, null, null, snapshot);
  const hasOtherThreads =
    svc.db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(
        and(
          eq(chiefThread.chiefId, chiefRow.id),
          ne(chiefThread.id, coordinatorThreadId),
          includingArchived(),
        ),
      )
      .limit(1)
      .get() !== undefined;
  return {
    chief: {
      chief: toChiefRecord(chiefRow, teamAgentRow),
      agentActor: teamAgentRow ? coordinatorRecordOf(teamAgentRow) : null,
      context: hasOtherThreads
        ? lastTurnContext(svc.db, chiefRow, undefined, snapshot)
        : coordinatorEnvelope.context,
      usage: hasOtherThreads
        ? channelUsageSummary(svc.db, chiefRow, undefined, snapshot)
        : coordinatorEnvelope.usage,
      watches: coordinatorEnvelope.watches,
      wakes: coordinatorEnvelope.wakes,
      orchestration: coordinatorEnvelope.orchestration,
      outage: coordinatorEnvelope.outage,
      conversationModel: null,
    },
    coordinatorChief: {
      threadId: coordinatorThreadId,
      chief: coordinatorEnvelope,
    },
  };
}
