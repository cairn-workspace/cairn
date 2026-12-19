import {
  ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES,
  type AccountSyncRunnerFailure,
  type MachineAccountSyncEventBody,
} from '@cairn/shared';
import {
  type AccountSyncKeyPair,
  createAccountSyncKeyPair,
  openAccountSync,
  sealAccountSync,
} from './account-sync-crypto.js';
import {
  type AccountSyncBundle,
  AccountSyncError,
  accountSyncBundleSchema,
} from './account-sync-material.js';
import type { SetupTokenEvents, SetupTokenSession } from './claude-setup-token.js';
import { isRunnerAccountVendor, type RunnerAccountVendor } from './runner-accounts.js';
import type { MachineAccountSyncStreamEvent } from './worker-stream.js';

const KEY_TTL_MS = 300_000;

export interface AccountSyncAgentOptions {
  readonly machineId: string;
  readonly accounts: {
    exportForSync(vendor: RunnerAccountVendor, accountId: string): Promise<AccountSyncBundle>;
    keepClaudeShareToken(accountId: string, token: string): void;
    importFromSync(
      vendor: RunnerAccountVendor,
      accountId: string,
      bundle: AccountSyncBundle,
    ): Promise<void>;
  };
  readonly report: (body: MachineAccountSyncEventBody) => Promise<unknown>;
  readonly startSetupToken?: (events: SetupTokenEvents) => Promise<SetupTokenSession>;
  readonly onImported?: () => void;
}

function failureOf(error: unknown): AccountSyncRunnerFailure {
  return error instanceof AccountSyncError ? error.failure : 'check-failed';
}

interface HeldKey {
  readonly pair: AccountSyncKeyPair;
  readonly vendor: RunnerAccountVendor;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createAccountSyncAgent(
  options: AccountSyncAgentOptions,
): (event: MachineAccountSyncStreamEvent) => Promise<void> {
  const keys = new Map<string, HeldKey>();
  const setups = new Map<string, SetupTokenSession>();

  const takeKey = (transferId: string): HeldKey | undefined => {
    const held = keys.get(transferId);
    if (held !== undefined) {
      clearTimeout(held.timer);
      keys.delete(transferId);
    }
    return held;
  };
  const endSetup = (authorizeId: string) => {
    setups.get(authorizeId)?.cancel();
    setups.delete(authorizeId);
  };
  const fail = (transferId: string, failure: AccountSyncRunnerFailure) =>
    options.report({ kind: 'failed', transferId, failure });

  return async (event) => {
    switch (event.type) {
      case 'machine.account.sync.prepare': {
        if (!isRunnerAccountVendor(event.vendor)) {
          await fail(event.transferId, 'check-failed');
          return;
        }
        takeKey(event.transferId);
        const pair = createAccountSyncKeyPair();
        const timer = setTimeout(() => takeKey(event.transferId), KEY_TTL_MS);
        timer.unref?.();
        keys.set(event.transferId, { pair, vendor: event.vendor, timer });
        await options.report({
          kind: 'key',
          transferId: event.transferId,
          publicKey: pair.publicKey,
        });
        return;
      }
      case 'machine.account.sync.export': {
        try {
          if (!isRunnerAccountVendor(event.vendor)) throw new AccountSyncError('check-failed');
          const bundle = await options.accounts.exportForSync(event.vendor, event.accountId);
          const plaintext = Buffer.from(JSON.stringify(bundle), 'utf8');
          if (plaintext.length > ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES) {
            throw new AccountSyncError('check-failed');
          }
          const sealed = sealAccountSync(plaintext, event.targetKey, {
            transferId: event.transferId,
            vendor: event.vendor,
            targetMachineId: event.targetMachineId,
          });
          plaintext.fill(0);
          await options.report({ kind: 'sealed', transferId: event.transferId, sealed });
        } catch (error) {
          await fail(event.transferId, failureOf(error));
        }
        return;
      }
      case 'machine.account.sync.import': {
        const held = takeKey(event.transferId);
        try {
          if (held === undefined || held.vendor !== event.vendor) {
            throw new AccountSyncError('check-failed');
          }
          let bundle: AccountSyncBundle;
          try {
            const plaintext = openAccountSync(event.sealed, held.pair, {
              transferId: event.transferId,
              vendor: event.vendor,
              targetMachineId: options.machineId,
            });
            bundle = accountSyncBundleSchema.parse(JSON.parse(plaintext.toString('utf8')));
            plaintext.fill(0);
          } catch {
            throw new AccountSyncError('check-failed');
          }
          await options.accounts.importFromSync(held.vendor, event.accountId, bundle);
          await options.report({ kind: 'imported', transferId: event.transferId });
          options.onImported?.();
        } catch (error) {
          await fail(event.transferId, failureOf(error));
        }
        return;
      }
      case 'machine.account.sync.authorize.start': {
        const { authorizeId, accountId } = event;
        endSetup(authorizeId);
        if (options.startSetupToken === undefined) {
          await options.report({ kind: 'authorize-failed', authorizeId });
          return;
        }
        try {
          const session = await options.startSetupToken({
            onUrl: (url) => void options.report({ kind: 'authorize-url', authorizeId, url }),
            onToken: (token) => {
              setups.delete(authorizeId);
              try {
                options.accounts.keepClaudeShareToken(accountId, token);
              } catch {
                void options.report({ kind: 'authorize-failed', authorizeId });
                return;
              }
              void options.report({ kind: 'authorized', authorizeId });
            },
            onFailed: () => {
              setups.delete(authorizeId);
              void options.report({ kind: 'authorize-failed', authorizeId });
            },
          });
          setups.set(authorizeId, session);
        } catch {
          await options.report({ kind: 'authorize-failed', authorizeId });
        }
        return;
      }
      case 'machine.account.sync.authorize.code':
        setups.get(event.authorizeId)?.submitCode(event.code);
        return;
      case 'machine.account.sync.authorize.cancel':
        endSetup(event.authorizeId);
        return;
    }
  };
}
