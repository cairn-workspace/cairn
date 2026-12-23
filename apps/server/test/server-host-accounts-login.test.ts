import { describe, expect, test, vi } from 'vitest';
import {
  cancelServerLogin,
  claimServerLoginRateWindow,
  getServerLoginPayload,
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
    expect(cancelled.state).toBe('cancelled');
    expect(session.controller.signal.aborted).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    clearTimeout(session.ttlTimer);
  });
});
