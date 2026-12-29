import type { AskUserAnswer } from '@cairn/shared';
import type { AppContext } from '../context.js';
import {
  refusalAnswersForApprovalCard,
  settleOarApprovalCard,
} from '../services/coordinator/interaction-card-settlement.js';
import type { OarApprovalSettlement } from '../services/oar/oar-control-plane-hooks.js';
import { svcOf } from './helpers.js';
import { syncApprovalSettlementToSession } from './oar-streams/approval-bridge.js';
import { oarWorkerDispatchOf } from './oar-streams.js';

export { refusalAnswersForApprovalCard };

export function settleOarApprovalAndResume(
  ctx: AppContext,
  input: {
    threadId: string;
    requestId: string;
    sessionId: string;
    answers: AskUserAnswer[];
  },
): OarApprovalSettlement {
  return settleOarApprovalCard(
    {
      ...svcOf(ctx),
      reposDir: ctx.reposDir,
      ...(ctx.dataDir !== undefined ? { dataDir: ctx.dataDir } : {}),
      ...(ctx.logger !== undefined ? { logger: ctx.logger } : {}),
      oarWorkers: () => oarWorkerDispatchOf(ctx),
      syncOarApproval: (settled) => syncApprovalSettlementToSession(ctx, settled),
    },
    input,
  );
}
