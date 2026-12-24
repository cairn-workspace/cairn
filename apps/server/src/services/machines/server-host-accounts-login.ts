import { chmodSync, existsSync, rmSync } from 'node:fs';
import type { ProviderLoginInteraction } from '@botiverse/oar';
import type { AccountLoginPayload } from '@cairn/shared';
import { ACCOUNT_LOGIN_RATE_WINDOW_MS, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS } from '@cairn/shared';
import { HttpError, notFound } from '../../lib/errors.js';
import { isTerminal, toPayload } from './server-host-accounts-auth.js';
import { ensureDir0700 } from './server-host-accounts-store.js';
import {
  type PiProviderAuthFactory,
  RATE_MAX_STARTS,
  SERVER_HOST_MACHINE_ID,
  SERVER_VENDOR_CATALOG,
  type ServerHostVendor,
  type ServerLoginSession,
} from './server-host-accounts-types.js';

export interface ServerAccountLoginHost {
  readonly sessionsById: Map<string, ServerLoginSession>;
  readonly piProviderAuthFactory: PiProviderAuthFactory;
  readonly getDeviceId: () => string;
  readonly accountDir: (vendor: ServerHostVendor, accountId: string) => string;
  readonly accountPaths: (
    vendor: ServerHostVendor,
    accountId: string,
  ) => { authPath: string; modelsPath: string };
  readonly invalidateAccountFiles: (vendor: ServerHostVendor, accountId: string) => void;
  readonly ensureAccount: (
    vendor: ServerHostVendor,
    accountId: string,
    label?: string,
    identity?: string,
  ) => void;
  readonly publishLoginState: (session: ServerLoginSession) => void;
  readonly publishPresence: (teamId: string) => void;
  readonly onAccountsChanged?: () => void;
}

export function scheduleServerLoginCleanup(
  sessionsById: Map<string, ServerLoginSession>,
  session: ServerLoginSession,
  ms: number,
): void {
  clearTimeout(session.ttlTimer);
  session.ttlTimer = setTimeout(() => {
    if (sessionsById.get(session.loginId) === session) {
      sessionsById.delete(session.loginId);
    }
  }, ms);
  session.ttlTimer.unref?.();
}

export function claimServerLoginRateWindow(
  rateWindows: Map<string, number[]>,
  teamId: string,
  now: number,
): void {
  const key = `${teamId}:${SERVER_HOST_MACHINE_ID}`;
  const fresh = (rateWindows.get(key) ?? []).filter(
    (ts) => now - ts < ACCOUNT_LOGIN_RATE_WINDOW_MS,
  );
  if (fresh.length >= RATE_MAX_STARTS) {
    rateWindows.set(key, fresh);
    throw new HttpError(429, 'Too many account login attempts; try again in a minute.');
  }
  fresh.push(now);
  rateWindows.set(key, fresh);
}

export function getServerLoginPayload(
  sessionsById: Map<string, ServerLoginSession>,
  params: { teamId: string; loginId: string },
): AccountLoginPayload {
  const session = sessionsById.get(params.loginId);
  if (session === undefined || session.teamId !== params.teamId) {
    throw notFound('Account login session');
  }
  return toPayload(session);
}

export function submitServerLoginCode(
  sessionsById: Map<string, ServerLoginSession>,
  params: { teamId: string; loginId: string; code: string },
): { ok: true; loginId: string } {
  const session = sessionsById.get(params.loginId);
  if (session === undefined || session.teamId !== params.teamId) {
    throw notFound('Account login session');
  }
  if (isTerminal(session.state)) {
    throw new HttpError(409, `Account login session already ${session.state}.`);
  }
  if (session.submitCode === undefined) {
    throw new HttpError(409, 'Account login session is not waiting for a verification code.');
  }
  session.submitCode(params.code);
  return { ok: true, loginId: params.loginId };
}

export function cancelServerLogin(
  sessionsById: Map<string, ServerLoginSession>,
  params: { teamId: string; loginId: string },
  publishLoginState: (session: ServerLoginSession) => void,
): { ok: true; loginId: string; state: AccountLoginPayload['state'] } {
  const session = sessionsById.get(params.loginId);
  if (session === undefined || session.teamId !== params.teamId) {
    throw notFound('Account login session');
  }
  if (!isTerminal(session.state)) {
    session.state = 'cancelled';
    session.controller.abort(new Error('Login cancelled'));
    session.rejectCode?.(new Error('Login cancelled'));
    publishLoginState(session);
    scheduleServerLoginCleanup(sessionsById, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
  }
  return { ok: true, loginId: params.loginId, state: session.state };
}

export async function runServerAccountLoginFlow(
  host: ServerAccountLoginHost,
  args: {
    readonly session: ServerLoginSession;
    readonly vendor: ServerHostVendor;
    readonly targetAccountId: string;
    readonly isFresh: boolean;
    readonly label?: string;
  },
): Promise<void> {
  const { session, vendor, targetAccountId, isFresh, label } = args;
  const accountDir = host.accountDir(vendor, targetAccountId);
  const cleanupFreshDir = () => {
    if (isFresh) {
      rmSync(accountDir, { recursive: true, force: true });
    }
    host.invalidateAccountFiles(vendor, targetAccountId);
  };
  ensureDir0700(accountDir);
  const paths = host.accountPaths(vendor, targetAccountId);
  const piProviderId = SERVER_VENDOR_CATALOG[vendor].piProviderId;

  const interaction: ProviderLoginInteraction = {
    signal: session.controller.signal,
    onEvent: (ev) => {
      if (isTerminal(session.state)) return;
      if (ev.kind === 'auth_url') {
        session.url = ev.url;
        if (session.state !== 'enter-code') session.state = 'open-url';
        host.publishLoginState(session);
      } else if (ev.kind === 'device_code') {
        session.url = ev.verificationUri;
        session.userCode = ev.userCode;
        if (session.state !== 'enter-code') session.state = 'open-url';
        host.publishLoginState(session);
      }
    },
    prompt: (prompt) =>
      new Promise<string>((resolve, reject) => {
        if (
          session.controller.signal.aborted ||
          prompt.signal?.aborted ||
          isTerminal(session.state)
        ) {
          reject(new Error('Login cancelled'));
          return;
        }
        const onAbort = () => {
          session.submitCode = undefined;
          session.rejectCode = undefined;
          reject(new Error('Login cancelled'));
        };
        session.controller.signal.addEventListener('abort', onAbort, { once: true });
        prompt.signal?.addEventListener('abort', onAbort, { once: true });
        session.submitCode = (code: string) => {
          session.controller.signal.removeEventListener('abort', onAbort);
          prompt.signal?.removeEventListener('abort', onAbort);
          session.submitCode = undefined;
          session.rejectCode = undefined;
          resolve(code);
        };
        session.rejectCode = (error: Error) => {
          session.controller.signal.removeEventListener('abort', onAbort);
          prompt.signal?.removeEventListener('abort', onAbort);
          session.submitCode = undefined;
          session.rejectCode = undefined;
          reject(error);
        };
        session.state = 'enter-code';
        host.publishLoginState(session);
      }),
  };

  try {
    const auth = await host.piProviderAuthFactory(paths);
    const status = await auth.login(piProviderId, 'oauth', interaction, {
      getDeviceId: host.getDeviceId,
      agentName: 'Cairn Coordinator',
    });
    if (session.controller.signal.aborted || isTerminal(session.state)) {
      cleanupFreshDir();
      if (!isTerminal(session.state)) {
        session.state = 'cancelled';
        host.publishLoginState(session);
        scheduleServerLoginCleanup(host.sessionsById, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
      }
      return;
    }
    if (!status.configured) {
      cleanupFreshDir();
      session.state = 'failed';
      session.error = 'Provider credential was not stored after login.';
      host.publishLoginState(session);
      scheduleServerLoginCleanup(host.sessionsById, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
      return;
    }
    if (existsSync(paths.authPath)) chmodSync(paths.authPath, 0o600);
    if (existsSync(paths.modelsPath)) chmodSync(paths.modelsPath, 0o600);
    host.invalidateAccountFiles(vendor, targetAccountId);
    const identity =
      status.label !== undefined && status.label !== 'OAuth' && status.label.trim() !== ''
        ? status.label.trim()
        : undefined;
    host.ensureAccount(vendor, targetAccountId, label, identity);
    session.state = 'completed';
    session.accountId = targetAccountId;
    host.publishLoginState(session);
    host.onAccountsChanged?.();
    host.publishPresence(session.teamId);
    scheduleServerLoginCleanup(host.sessionsById, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
  } catch (err) {
    cleanupFreshDir();
    if (isTerminal(session.state)) return;
    if (session.controller.signal.aborted) {
      session.state = 'cancelled';
    } else {
      session.state = 'failed';
      session.error = err instanceof Error ? err.message : String(err);
    }
    host.publishLoginState(session);
    scheduleServerLoginCleanup(host.sessionsById, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
  }
}
