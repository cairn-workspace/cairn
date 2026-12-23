import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  cancelServerLogin,
  claimServerLoginRateWindow,
  getServerLoginPayload,
  runServerAccountLoginFlow,
  type ServerAccountLoginHost,
  scheduleServerLoginCleanup,
  submitServerLoginCode,
} from '../src/services/machines/server-host-accounts-login.js';
import {
  RATE_MAX_STARTS,
  type ServerLoginSession,
} from '../src/services/machines/server-host-accounts-types.js';

function makeSession(overrides: Partial<ServerLoginSession> = {}): ServerLoginSession {
  return {
    loginId: 'login-1',
    teamId: 'team-1',
    vendor: 'codex',
    state: 'enter-code',
    ttlTimer: setTimeout(() => {}, 60_000),
    controller: new AbortController(),
    ...overrides,
  };
}

describe('server-host-accounts-login helpers', () => {
  test('claimServerLoginRateWindow rejects after rate limit is reached', () => {
    const windows = new Map<string, number[]>();
    const now = 1_700_000_000_000;
    for (let i = 0; i < RATE_MAX_STARTS; i += 1) {
      claimServerLoginRateWindow(windows, 'team-1', now + i);
    }
    expect(() => claimServerLoginRateWindow(windows, 'team-1', now + RATE_MAX_STARTS)).toThrow(
      /Too many account login attempts/,
    );
  });

  test('submitServerLoginCode and cancelServerLogin manage session lifecycle', () => {
    const sessions = new Map<string, ServerLoginSession>();
    const onSubmit = vi.fn();
    const session = makeSession({ submitCode: onSubmit });
    sessions.set(session.loginId, session);

    expect(getServerLoginPayload(sessions, { teamId: 'team-1', loginId: 'login-1' }).state).toBe(
      'enter-code',
    );
    expect(
      submitServerLoginCode(sessions, { teamId: 'team-1', loginId: 'login-1', code: '123456' }),
    ).toEqual({
      ok: true,
      loginId: 'login-1',
    });
    expect(onSubmit).toHaveBeenCalledWith('123456');

    const publish = vi.fn();
    const cancelled = cancelServerLogin(
      sessions,
      { teamId: 'team-1', loginId: 'login-1' },
      publish,
    );
    expect(cancelled).toEqual({
      ok: true,
      loginId: 'login-1',
      state: 'cancelled',
    });
    expect(session.controller.signal.aborted).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    clearTimeout(session.ttlTimer);
  });

  test('scheduleServerLoginCleanup deletes only the matching session instance', async () => {
    vi.useFakeTimers();
    try {
      const sessions = new Map<string, ServerLoginSession>();
      const first = makeSession({ loginId: 'login-a' });
      const second = makeSession({ loginId: 'login-b' });
      const replacement = makeSession({ loginId: 'login-b' });
      sessions.set('login-a', first);
      sessions.set('login-b', second);

      scheduleServerLoginCleanup(sessions, first, 10);
      scheduleServerLoginCleanup(sessions, second, 10);
      sessions.set('login-b', replacement);

      await vi.advanceTimersByTimeAsync(15);
      expect(sessions.has('login-a')).toBe(false);
      expect(sessions.get('login-b')).toBe(replacement);
      clearTimeout(replacement.ttlTimer);
    } finally {
      vi.useRealTimers();
    }
  });

  test('runServerAccountLoginFlow handles auth_url, device_code, and fresh dir cleanup on failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-login-flow-'));
    try {
      const sessions = new Map<string, ServerLoginSession>();
      const session = makeSession({ loginId: 'login-flow', state: 'starting' });
      sessions.set(session.loginId, session);
      const acctDir = join(root, 'acct-fresh');
      const publishedStates: string[] = [];

      const host: ServerAccountLoginHost = {
        sessionsById: sessions,
        piProviderAuthFactory: async () => ({
          status: vi.fn(),
          logout: vi.fn(),
          login: async (_providerId, _method, interaction) => {
            writeFileSync(join(acctDir, 'temp.txt'), 'x');
            interaction.onEvent({ kind: 'auth_url', url: 'https://auth.example.com/start' });
            expect(session.state).toBe('open-url');
            expect(session.url).toBe('https://auth.example.com/start');

            session.state = 'enter-code';
            interaction.onEvent({ kind: 'auth_url', url: 'https://auth.example.com/keep' });
            expect(session.state).toBe('enter-code');

            session.state = 'starting';
            interaction.onEvent({
              kind: 'device_code',
              verificationUri: 'https://auth.example.com/device',
              userCode: 'ABCD-1234',
            });
            expect(session.state).toBe('open-url');
            expect(session.userCode).toBe('ABCD-1234');

            session.state = 'enter-code';
            interaction.onEvent({
              kind: 'device_code',
              verificationUri: 'https://auth.example.com/device2',
              userCode: 'EFGH-5678',
            });
            expect(session.state).toBe('enter-code');

            throw new Error('oauth aborted');
          },
        }),
        getDeviceId: () => 'dev-1',
        accountDir: () => acctDir,
        accountPaths: () => ({
          authPath: join(acctDir, 'auth.json'),
          modelsPath: join(acctDir, 'models.json'),
        }),
        invalidateAccountFiles: vi.fn(),
        ensureAccount: vi.fn(),
        publishLoginState: (s) => publishedStates.push(s.state),
        publishPresence: vi.fn(),
      };

      await runServerAccountLoginFlow(host, {
        session,
        vendor: 'codex',
        targetAccountId: 'acct-fresh',
        isFresh: true,
      });

      expect(session.state).toBe('failed');
      expect(existsSync(acctDir)).toBe(false);
      expect(publishedStates.length).toBeGreaterThanOrEqual(4);
      clearTimeout(session.ttlTimer);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
