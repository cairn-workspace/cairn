import { describe, expect, test } from 'vitest';
import {
  ACCOUNT_LOGIN_MODES,
  accountLoginModeSchema,
  machineStreamEventSchema,
  startAccountLoginBodySchema,
} from '../src/protocol/machine-wire.js';

describe('doubao web_quota shared protocol', () => {
  test('ACCOUNT_LOGIN_MODES and schemas accept web_quota', () => {
    expect(ACCOUNT_LOGIN_MODES).toContain('web_quota');
    expect(accountLoginModeSchema.parse('web_quota')).toBe('web_quota');
    expect(startAccountLoginBodySchema.parse({ mode: 'web_quota', accountId: 'acct_1' })).toEqual({
      mode: 'web_quota',
      accountId: 'acct_1',
    });
    const loginEv = machineStreamEventSchema.parse({
      type: 'machine.account.login.start',
      loginId: 'login-1',
      vendor: 'doubao',
      accountId: 'acct_1',
      mode: 'web_quota',
    });
    expect(loginEv.type).toBe('machine.account.login.start');
  });

  test('machine.account.ensure_quota_fresh accepts vendor doubao', () => {
    const ev = machineStreamEventSchema.parse({
      type: 'machine.account.ensure_quota_fresh',
      vendor: 'doubao',
      trigger: 'panel_open',
      accountIds: ['acct_db1'],
    });
    expect(ev).toEqual({
      type: 'machine.account.ensure_quota_fresh',
      vendor: 'doubao',
      trigger: 'panel_open',
      accountIds: ['acct_db1'],
    });
  });
});
