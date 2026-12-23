import { expect, test } from 'vitest';
import { accountNoteOf } from '../src/api/account-notes.js';

const exhausted = {
  kind: 'quota_exhausted',
  vendor: 'claude',
  pausedTasks: 2,
  recap: { windowHours: 5, totalTokens: 0, consumerCount: 0, accounts: [], topConsumers: [] },
};

test('a quota note says every account ran out only when no single account is named', () => {
  expect(accountNoteOf(exhausted)?.text).toBe('{vendor} 全部账号已用完，{n} 个任务已暂停');
  const one = accountNoteOf({ ...exhausted, exhaustedAccountLabel: 'work' });
  expect(one?.text).toBe('{vendor} {account} 额度用完，{n} 个任务已暂停');
  expect(one?.vars).toMatchObject({ account: 'work', n: '2' });
});

test('other rows are left to the caller', () => {
  expect(accountNoteOf({ kind: 'something_else' })).toBeNull();
});
