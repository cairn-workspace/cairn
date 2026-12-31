import { join } from 'node:path';
import type { GitIdentity, SecretBox, UserRecord } from '@cairn/shared';
import type { Logger } from 'pino';
import {
  applyOarQuotaWait,
  releaseOarQuotaWaitForHandoff,
} from '../../accounts/providers/quota-wait.js';
import type { Db } from '../../db/client.js';
import { nowMs } from '../../lib/ids.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import {
  coordinatorHandoffSummarizer,
  handoffOarSession,
  type OarHandoffSummarize,
  type OarSessionHandoffDeps,
} from './oar-session-handoff.js';
import { OarStreamStore } from './oar-stream-store.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch.js';
import type { TestMergeHub } from './oar-worker-dispatch-deps.js';
import { createWorkerForkSummarizer } from './worker-compaction.js';

export interface OarWorkerDispatchContext {
  db: Db;
  homeDir: string;
  dataDir?: string | undefined;
  oarStreamStore?: OarStreamStore | undefined;
  machineHub: Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'> & TestMergeHub;
  secretBox: SecretBox;
  team: { id: string };
  user?: UserRecord | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  hub?: TeamStreamHub | undefined;
  convHub?: ConversationStreamHub | undefined;
  logger?: Pick<Logger, 'warn'> | undefined;
  oarHandoffSummarize?: OarHandoffSummarize | undefined;
}

export function oarStreamStoreOf(
  ctx: Pick<OarWorkerDispatchContext, 'db' | 'homeDir' | 'oarStreamStore'>,
): OarStreamStore {
  ctx.oarStreamStore ??= new OarStreamStore({
    db: ctx.db,
    streamsDir: join(ctx.homeDir, 'streams'),
  });
  return ctx.oarStreamStore;
}

type OptionalOneShotSupervisor = {
  readonly oarCoordinatorSupervisor?:
    | {
        runOneShot(
          req: import('../../services/coordinator/coordinator-oneshot.js').OarOneShotRequest,
        ): Promise<
          import('../../services/coordinator/coordinator-oneshot.js').OarOneShotOutput | null
        >;
      }
    | undefined;
};

export type QuotaWaitDispatchContext = OptionalOneShotSupervisor &
  Pick<
    OarWorkerDispatchContext,
    | 'db'
    | 'homeDir'
    | 'dataDir'
    | 'oarStreamStore'
    | 'secretBox'
    | 'team'
    | 'user'
    | 'githubAppIdentity'
    | 'hub'
    | 'convHub'
    | 'logger'
    | 'oarHandoffSummarize'
  > & {
    machineHub: Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'>;
  };

export function oarHandoffDepsOf(
  ctx: QuotaWaitDispatchContext & { hub: TeamStreamHub; user: UserRecord },
): OarSessionHandoffDeps {
  return {
    db: ctx.db,
    store: oarStreamStoreOf(ctx),
    machineHub: ctx.machineHub,
    secretBox: ctx.secretBox,
    dataDir: ctx.dataDir,
    teamId: ctx.team.id,
    hub: ctx.hub,
    user: ctx.user,
    forkSummarize: createWorkerForkSummarizer({ resolveTarget: async () => null }),
    summarize:
      ctx.oarHandoffSummarize ??
      (() => {
        const sup = ctx.oarCoordinatorSupervisor;
        return coordinatorHandoffSummarizer({
          db: ctx.db,
          box: ctx.secretBox,
          ...(sup ? { oarOneShot: (req) => sup.runOneShot(req) } : {}),
        });
      })(),
    ...(ctx.logger !== undefined ? { logger: ctx.logger } : {}),
  };
}

export function quotaWaitDispatchPorts(
  ctx: QuotaWaitDispatchContext,
): Pick<
  OarWorkerDispatchDeps,
  'readTodo' | 'releaseQuotaWait' | 'handOffToRunner' | 'applyQuotaWait'
> {
  const { hub, user } = ctx;
  return {
    readTodo: (todoId: string) => getTodo({ db: ctx.db, homeDir: ctx.homeDir }, todoId),
    ...(hub !== undefined && user !== undefined
      ? {
          releaseQuotaWait: (sessionId: string) =>
            releaseOarQuotaWaitForHandoff({ db: ctx.db, hub, user }, sessionId),
          handOffToRunner: (input) =>
            handoffOarSession(oarHandoffDepsOf({ ...ctx, hub, user }), input),
          applyQuotaWait: (input) => {
            const retryAfterMs =
              input.limitedUntil !== null ? Math.max(0, input.limitedUntil - nowMs()) : null;
            applyOarQuotaWait(
              { db: ctx.db, hub, user, store: oarStreamStoreOf(ctx) },
              {
                sessionId: input.sessionId,
                teamId: input.teamId,
                resetsAt: input.limitedUntil,
                block: {
                  kind: 'quota',
                  providerId: input.vendor,
                  label: input.vendor,
                  reason: `All online runners signed in to ${input.vendor} are currently rate limited.`,
                  ...(retryAfterMs !== null ? { retryAfterMs } : {}),
                },
              },
            );
          },
        }
      : {}),
  };
}

export function oarWorkerDispatchOf(ctx: OarWorkerDispatchContext): OarWorkerDispatchDeps {
  return {
    db: ctx.db,
    machineHub: ctx.machineHub,
    testMergeHub: ctx.machineHub,
    store: oarStreamStoreOf(ctx),
    teamId: ctx.team.id,
    secretBox: ctx.secretBox,
    githubAppIdentity: ctx.githubAppIdentity,
    ...(ctx.dataDir !== undefined ? { dataDir: ctx.dataDir } : {}),
    ...(ctx.hub !== undefined ? { hub: ctx.hub } : {}),
    ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
    ...(ctx.logger !== undefined ? { logger: ctx.logger } : {}),
    ...quotaWaitDispatchPorts(ctx),
  };
}
