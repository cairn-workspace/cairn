import type { AccountVendor, GitIdentity, SecretBox, TodoRecord } from '@cairn/shared';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import type { ConversationStreamHub } from '../../system/events.js';
import type { OarStreamStore } from './oar-stream-store.js';

export type OarWorkerSessionHub = Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'>;
export type TestMergeHub = Pick<
  MachineWakeHub,
  'isConnected' | 'connectionId' | 'onDisconnect' | 'pushWorkspaceTestMerge'
>;
export type OarWorkerTeamHub = {
  publishTodoDoc: (teamId: string, doc: TodoRecord) => void;
  publish?: (teamId: string, make: () => { type: 'session.updated' }) => unknown;
};

export interface OarWorkerReconcileScope {
  teamId?: string;
  machineId?: string;
}

export interface OarWorkerDispatchDeps {
  db: Db;
  machineHub: OarWorkerSessionHub;
  testMergeHub?: TestMergeHub | undefined;
  store: OarStreamStore;
  teamId: string;
  secretBox: SecretBox;
  dataDir?: string | undefined;
  hub?: OarWorkerTeamHub | undefined;
  convHub?: ConversationStreamHub | undefined;
  readTodo?: ((todoId: string) => TodoRecord | null) | undefined;
  logger?: Pick<Logger, 'warn'>;
  githubAppIdentity?: GitIdentity | null | undefined;
  /** Clears a quota wait so an owner follow-up can resume a rate-limited session. */
  releaseQuotaWait?: ((sessionId: string) => boolean) | undefined;
  handOffToRunner?:
    | ((input: {
        sessionId: string;
        machineId: string;
        accountId?: string;
        automatic?: boolean;
      }) => Promise<{ runEpoch: number }>)
    | undefined;
  /** Parks a session behind a Gate 3 quota wait when all eligible runners are rate limited. */
  applyQuotaWait?:
    | ((input: {
        sessionId: string;
        teamId: string;
        vendor: AccountVendor;
        limitedUntil: number | null;
      }) => void)
    | undefined;
}
