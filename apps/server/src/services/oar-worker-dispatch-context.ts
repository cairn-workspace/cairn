import { join } from 'node:path';
import {
  type GitIdentity,
  localCommitIdentity,
  type SecretBox,
  type UserRecord,
} from '@cairn/shared';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import type { TeamStreamHub } from './events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { OarStreamStore } from './oar-stream-store.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch.js';
import { releaseOarQuotaWaitForHandoff } from './quota-wait.js';

export interface OarWorkerDispatchContext {
  db: Db;
  homeDir: string;
  dataDir?: string | undefined;
  oarStreamStore?: OarStreamStore | undefined;
  machineHub: Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'>;
  secretBox: SecretBox;
  team: { id: string };
  user?: UserRecord | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  hub?: TeamStreamHub | undefined;
  logger?: Pick<Logger, 'warn'> | undefined;
}

export function oarStreamStoreOf(ctx: OarWorkerDispatchContext): OarStreamStore {
  ctx.oarStreamStore ??= new OarStreamStore({
    db: ctx.db,
    streamsDir: join(ctx.homeDir, 'streams'),
  });
  return ctx.oarStreamStore;
}

export function oarWorkerDispatchOf(ctx: OarWorkerDispatchContext): OarWorkerDispatchDeps {
  const { hub, user } = ctx;
  return {
    db: ctx.db,
    machineHub: ctx.machineHub,
    store: oarStreamStoreOf(ctx),
    teamId: ctx.team.id,
    secretBox: ctx.secretBox,
    commitIdentity: ctx.githubAppIdentity ?? localCommitIdentity(user?.displayName ?? 'Cairn'),
    ...(ctx.dataDir !== undefined ? { dataDir: ctx.dataDir } : {}),
    ...(hub !== undefined ? { hub } : {}),
    ...(ctx.logger !== undefined ? { logger: ctx.logger } : {}),
    ...(hub !== undefined && user !== undefined
      ? {
          releaseQuotaWait: (sessionId: string) =>
            releaseOarQuotaWaitForHandoff({ db: ctx.db, hub, user }, sessionId),
        }
      : {}),
  };
}
