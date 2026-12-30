import { join } from 'node:path';
import { accountDirFor, type DoubaoUsageDeps, startDoubaoWebQrLogin } from '@cairn/oar-runtime';
import { ACCOUNT_VENDOR_NAMES, type MachineAccountLoginEventBody } from '@cairn/shared';
import type { ActiveLoginEntry, RunnerAccountVendor, StoredAccountMeta } from './types.js';

// Narrow local context interface keeps this module free of type-only import cycles
// with login.ts (dependency-cruiser tracks import type edges).

const DOUBAO_WEB_QR_LOGIN_TIMEOUT_MS = 285_000;
const DOUBAO_WEB_QR_DEFAULT_POLL_INTERVAL_MS = 2_000;

interface DoubaoWebQuotaLoginRequest {
  readonly loginId: string;
  readonly targetAccountId: string;
  readonly label?: string;
  readonly onEvent: (event: MachineAccountLoginEventBody) => void | Promise<void>;
}

/**
 * Signs in the Doubao web quota cookie session via `startDoubaoWebQrLogin` and emits the
 * standard runner login events (`starting` -> `scan` with PNG base64 -> `completed`/`failed`/`cancelled`).
 * Per-account `web-session.json` lives inside `<home>/accounts/doubao/<accountId>` so sibling
 * Doubao accounts never overwrite each other's cookies. Session is persisted atomically by
 * `startDoubaoWebQrLogin` before `completed` is emitted; cancel/fail leaves any prior session intact.
 */
interface DoubaoWebLoginContext {
  readonly home: string;
  readonly activeLogins: Map<string, ActiveLoginEntry>;
  readonly doubaoUsageDeps?: DoubaoUsageDeps;
  readonly doubaoWebPollIntervalMs?: number;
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

    let latestQr: string | undefined;
    let scannedNotified = false;

    const result = await startDoubaoWebQrLogin(
      {
        env: { ...loginEnv, DOUBAO_WEB_SESSION_FILE: sessionPath },
        sessionPath,
        timeoutMs: DOUBAO_WEB_QR_LOGIN_TIMEOUT_MS,
        pollIntervalMs: ctx.doubaoWebPollIntervalMs ?? DOUBAO_WEB_QR_DEFAULT_POLL_INTERVAL_MS,
        signal: controller.signal,
        onScan: (qrPngBase64) => {
          latestQr = qrPngBase64;
          void emit({ loginId, vendor, state: 'scan', qr: qrPngBase64 });
        },
        onStatus: (status) => {
          if (status === 'scanned' && !scannedNotified) {
            scannedNotified = true;
            void emit({
              loginId,
              vendor,
              state: 'scan',
              ...(latestQr !== undefined ? { qr: latestQr } : {}),
              identity: 'qr:scanned',
            });
          }
        },
      },
      ctx.doubaoUsageDeps,
    );

    if (result.kind === 'logged_in') {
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
      const resolvedIdentity =
        meta.lastIdentity ??
        (scannedNotified ? label?.trim() || ACCOUNT_VENDOR_NAMES.doubao : undefined);
      await emit({
        loginId,
        vendor,
        state: 'completed',
        accountId: targetAccountId,
        ...(resolvedIdentity !== undefined ? { identity: resolvedIdentity } : {}),
      });
      return;
    }

    if (result.kind === 'cancelled' || controller.signal.aborted) {
      await emit({ loginId, vendor, state: 'cancelled' });
      return;
    }

    const error =
      result.reason === 'expired'
        ? '豆包网页二维码已过期，请重新发起扫码'
        : result.reason === 'refused'
          ? '豆包网页扫码被拒绝，请重新扫码'
          : result.reason === 'timed_out'
            ? '等待豆包扫码确认超时，请重新发起'
            : result.detail || '豆包网页额度扫码失败';
    await emit({ loginId, vendor, state: 'failed', error });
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
    ctx.activeLogins.delete(loginId);
    endLogin();
  }
}
