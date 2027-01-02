import { join } from 'node:path';
import {
  accountDirFor,
  DOUBAO_WEB_LOGIN_URL,
  sanitizeDoubaoCookieHeader,
  writeDoubaoWebSession,
} from '@cairn/oar-runtime';
import { ACCOUNT_VENDOR_NAMES, type MachineAccountLoginEventBody } from '@cairn/shared';
import type { ActiveLoginEntry, RunnerAccountVendor, StoredAccountMeta } from './types.js';

const DOUBAO_WEB_LOGIN_TIMEOUT_MS = 285_000;

interface DoubaoWebQuotaLoginRequest {
  readonly loginId: string;
  readonly targetAccountId: string;
  readonly label?: string;
  readonly onEvent: (event: MachineAccountLoginEventBody) => void | Promise<void>;
}

interface DoubaoWebLoginContext {
  readonly home: string;
  readonly activeLogins: Map<string, ActiveLoginEntry>;
  readonly doubaoWebLoginTimeoutMs?: number;
  accountCliEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string>;
  ensureAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    label?: string,
    known?: { readonly identity?: string; readonly plan?: string },
  ): StoredAccountMeta;
  clearSuspension(vendor: RunnerAccountVendor, accountId: string): void;
  resetAccountProbeCache(vendor: RunnerAccountVendor, accountId: string): void;
  saveState(): void;
  notifyChange(): void;
  onAccountSignedIn?(vendor: RunnerAccountVendor, accountId: string): void;
  cancelLogin(loginId: string): boolean;
}

type WebCookieWaitOutcome =
  | { readonly kind: 'submitted'; readonly cookie: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'timed_out' };

export async function runDoubaoWebQuotaLogin(
  ctx: DoubaoWebLoginContext,
  req: DoubaoWebQuotaLoginRequest,
): Promise<void> {
  const vendor = 'doubao' as const;
  const { loginId, targetAccountId, label } = req;
  const emit = async (ev: MachineAccountLoginEventBody): Promise<void> => {
    await req.onEvent(ev);
  };

  const unfinished = [...ctx.activeLogins].filter(([, active]) => active.vendor === vendor);
  for (const [unfinishedId] of unfinished) ctx.cancelLogin(unfinishedId);
  await Promise.all(unfinished.map(([, active]) => active.ended));

  const controller = new AbortController();
  let endLogin = () => {};
  const ended = new Promise<void>((resolve) => {
    endLogin = resolve;
  });
  const entry: ActiveLoginEntry = { vendor, controller, ended };
  ctx.activeLogins.set(loginId, entry);

  try {
    await emit({ loginId, vendor, state: 'starting' });
    const loginEnv = ctx.accountCliEnv(vendor, targetAccountId);
    const sessionPath =
      loginEnv.DOUBAO_WEB_SESSION_FILE?.trim() ||
      join(accountDirFor(ctx.home, vendor, targetAccountId), 'web-session.json');

    const timeoutMs = ctx.doubaoWebLoginTimeoutMs ?? DOUBAO_WEB_LOGIN_TIMEOUT_MS;
    const waitOutcome = new Promise<WebCookieWaitOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: WebCookieWaitOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        entry.submitCode = undefined;
        entry.rejectCode = undefined;
        resolve(outcome);
      };
      const onAbort = () => finish({ kind: 'cancelled' });
      const timer = setTimeout(() => finish({ kind: 'timed_out' }), timeoutMs);
      timer.unref?.();
      if (controller.signal.aborted) {
        finish({ kind: 'cancelled' });
        return;
      }
      controller.signal.addEventListener('abort', onAbort, { once: true });
      entry.submitCode = (cookie: string) => finish({ kind: 'submitted', cookie });
      entry.rejectCode = () => finish({ kind: 'cancelled' });
    });

    await emit({ loginId, vendor, state: 'scan', url: DOUBAO_WEB_LOGIN_URL });
    const outcome = await waitOutcome;

    if (outcome.kind === 'cancelled' || controller.signal.aborted) {
      await emit({ loginId, vendor, state: 'cancelled' });
      return;
    }

    if (outcome.kind === 'timed_out') {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: '等待豆包登录超时，请重新发起',
      });
      return;
    }

    const sanitized = sanitizeDoubaoCookieHeader(outcome.cookie);
    if (sanitized === null) {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: '未检测到有效的豆包登录会话，请在窗口中完成登录后重试',
      });
      return;
    }

    writeDoubaoWebSession({ cookie: sanitized, updatedAt: new Date().toISOString() }, sessionPath);
    const meta = ctx.ensureAccount(
      vendor,
      targetAccountId,
      label?.trim() || ACCOUNT_VENDOR_NAMES.doubao,
    );
    ctx.clearSuspension(vendor, targetAccountId);
    ctx.resetAccountProbeCache(vendor, targetAccountId);
    ctx.saveState();
    ctx.notifyChange();
    ctx.onAccountSignedIn?.(vendor, targetAccountId);
    const resolvedIdentity = meta.lastIdentity;
    await emit({
      loginId,
      vendor,
      state: 'completed',
      accountId: targetAccountId,
      ...(resolvedIdentity !== undefined ? { identity: resolvedIdentity } : {}),
    });
  } catch (error) {
    if (controller.signal.aborted) {
      await emit({ loginId, vendor, state: 'cancelled' });
    } else {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    entry.submitCode = undefined;
    entry.rejectCode = undefined;
    ctx.activeLogins.delete(loginId);
    endLogin();
  }
}
