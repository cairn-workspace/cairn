import { join } from 'node:path';
import {
  type GitIdentity,
  localCommitIdentity,
  type SecretBox,
  type UserRecord,
} from '@cairn/shared';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { OarStreamStore } from './oar-stream-store.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch.js';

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
  hub?: OarWorkerDispatchDeps['hub'];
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
  return {
    db: ctx.db,
    machineHub: ctx.machineHub,
    store: oarStreamStoreOf(ctx),
    teamId: ctx.team.id,
    secretBox: ctx.secretBox,
    commitIdentity: ctx.githubAppIdentity ?? localCommitIdentity(ctx.user?.displayName ?? 'Cairn'),
    ...(ctx.dataDir !== undefined ? { dataDir: ctx.dataDir } : {}),
    ...(ctx.hub !== undefined ? { hub: ctx.hub } : {}),
    ...(ctx.logger !== undefined ? { logger: ctx.logger } : {}),
  };
}
