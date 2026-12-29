import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { accountDirFor, startDoubaoWebQrLogin } from '@cairn/oar-runtime';
import type { MachineAccountLoginEventBody } from '@cairn/shared';
import { removeAccountDirInsideStore } from './storage.js';
import type {
  ActiveLoginEntry,
  RunnerAccountVendor,
  StartRunnerLoginOptions,
  StoredAccountMeta,
  StoredVendorState,
} from './types.js';

export interface DoubaoWebQuotaLoginContext {
  readonly home: string;
  readonly vendors: Record<RunnerAccountVendor, StoredVendorState>;
  readonly activeLogins: Map<string, ActiveLoginEntry>;
  readonly accountCliEnv: (
    vendor: RunnerAccountVendor,
    accountId: string,
  ) => Record<string, string>;
  readonly ensureAccount: (
    vendor: RunnerAccountVendor,
    accountId: string,
    label?: string,
  ) => StoredAccountMeta;
  readonly clearSuspension: (vendor: RunnerAccountVendor, accountId: string) => void;
  readonly resetAccountProbeCache: (vendor: RunnerAccountVendor, accountId: string) => void;
  readonly cancelLogin: (loginId: string) => boolean;
  readonly saveState: () => void;
  readonly notifyChange: () => void;
  readonly onAccountSignedIn?: (vendor: RunnerAccountVendor, accountId: string) => void;
  readonly startDoubaoWebQrLogin?: typeof startDoubaoWebQrLogin;
}

export async function runDoubaoWebQuotaLogin(
  ctx: DoubaoWebQuotaLoginContext,
  opts: StartRunnerLoginOptions,
  emit: (ev: MachineAccountLoginEventBody) => Promise<void>,
): Promise<void> {
  const { loginId, vendor, label } = opts;
  if (vendor !== 'doubao') {
    await emit({
      loginId,
      vendor,
      state: 'failed',
      error: `Web quota login is only supported for doubao`,
    });
    return;
  }

  const existingId = opts.accountId?.trim();
  const isFresh = existingId === undefined || existingId === '';
  const targetAccountId = isFresh ? `acct_${randomBytes(6).toString('hex')}` : existingId;
  const cleanupFreshDir = () => {
    if (isFresh) {
      removeAccountDirInsideStore(ctx.home, 'doubao', targetAccountId);
    }
  };

  const unfinished = [...ctx.activeLogins].filter(([, active]) => active.vendor === 'doubao');
  for (const [unfinishedId] of unfinished) ctx.cancelLogin(unfinishedId);
  await Promise.all(unfinished.map(([, active]) => active.ended));

  const controller = new AbortController();
  let endLogin = () => {};
  const ended = new Promise<void>((resolve) => {
    endLogin = resolve;
  });
  ctx.activeLogins.set(loginId, { vendor: 'doubao', controller, ended });

  await emit({ loginId, vendor: 'doubao', state: 'starting' });

  const env = ctx.accountCliEnv('doubao', targetAccountId);
  const sessionPath =
    env.DOUBAO_WEB_SESSION_FILE ??
    join(accountDirFor(ctx.home, 'doubao', targetAccountId), 'web-session.json');
  const qrLogin = ctx.startDoubaoWebQrLogin ?? startDoubaoWebQrLogin;

  try {
    const result = await qrLogin({
      sessionPath,
      env,
      signal: controller.signal,
      onScan: (qr) => {
        void emit({ loginId, vendor: 'doubao', state: 'scan', qr });
      },
    });

    if (controller.signal.aborted || result.kind === 'cancelled') {
      cleanupFreshDir();
      await emit({ loginId, vendor: 'doubao', state: 'cancelled' });
      return;
    }

    if (result.kind !== 'logged_in') {
      cleanupFreshDir();
      await emit({
        loginId,
        vendor: 'doubao',
        state: 'failed',
        error: result.detail,
      });
      return;
    }

    if (!existsSync(result.sessionPath)) {
      cleanupFreshDir();
      await emit({
        loginId,
        vendor: 'doubao',
        state: 'failed',
        error: 'Doubao web session file was not persisted',
      });
      return;
    }

    if (isFresh) {
      ctx.ensureAccount('doubao', targetAccountId, label);
    }
    ctx.clearSuspension('doubao', targetAccountId);
    ctx.resetAccountProbeCache('doubao', targetAccountId);
    ctx.notifyChange();
    ctx.onAccountSignedIn?.('doubao', targetAccountId);
    await emit({
      loginId,
      vendor: 'doubao',
      state: 'completed',
      accountId: targetAccountId,
    });
  } catch (error) {
    cleanupFreshDir();
    if (controller.signal.aborted) {
      await emit({ loginId, vendor: 'doubao', state: 'cancelled' });
      return;
    }
    await emit({
      loginId,
      vendor: 'doubao',
      state: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    ctx.activeLogins.delete(loginId);
    endLogin();
  }
}
