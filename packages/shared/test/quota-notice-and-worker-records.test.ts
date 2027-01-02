import { describe, expect, test } from 'vitest';
import {
  ACCOUNT_SWITCH_EVENT,
  accountSwitchRecordSchema,
  isAllowanceBillingOrQuotaErrorText,
  isStandaloneAntigravityQuotaNotice,
  SYSTEM_INPUT,
  stripStandaloneAntigravityQuotaNotice,
  systemInputSourceOf,
  turnErrorKind,
  WORKER_COMPACTION_EVENT,
  workerCompactionRecordSchema,
} from '../src/index.js';

describe('quota detection and worker stream record schemas', () => {
  test('the used-up rule matches Antigravity Individual and Third-party quota reached notices', () => {
    expect(
      isAllowanceBillingOrQuotaErrorText(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.',
      ),
    ).toBe(true);
    expect(
      isAllowanceBillingOrQuotaErrorText(
        'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 1h0m0s.',
      ),
    ).toBe(true);
    expect(isAllowanceBillingOrQuotaErrorText('TypeError: cannot read property of undefined')).toBe(
      false,
    );
  });

  test('turnErrorKind prioritizes structured quota and rate_limited failure codes', () => {
    expect(turnErrorKind('Some opaque upstream text', 'quota')).toBe('quota');
    expect(turnErrorKind('Some opaque upstream text', 'rate_limited')).toBe('quota');
    expect(turnErrorKind('unknown error', 'unknown')).toBe('unknown');
  });

  test('detects and strips only standalone Antigravity quota warning lines', () => {
    const notice =
      '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n';
    expect(isStandaloneAntigravityQuotaNotice(notice)).toBe(true);
    expect(stripStandaloneAntigravityQuotaNotice(`PR 已合入。\n${notice}`)).toBe('PR 已合入。');

    const padded = `${'\t'.repeat(2000)} ⚠ ${'\t'.repeat(2000)}Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.${'\t'.repeat(2000)}`;
    expect(isStandaloneAntigravityQuotaNotice(padded)).toBe(true);
    expect(stripStandaloneAntigravityQuotaNotice(`完成。\n${padded}`)).toBe('完成。');

    const quoted =
      'The CLI says: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.';
    expect(isStandaloneAntigravityQuotaNotice(quoted)).toBe(false);
    expect(stripStandaloneAntigravityQuotaNotice(quoted)).toBe(quoted);
  });

  test('accountSwitchRecordSchema accepts optional display and summary fields while staying backward compatible', () => {
    const legacy = accountSwitchRecordSchema.parse({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'antigravity',
      fromAccountId: 'acct-1',
      toAccountId: 'acct-2',
      automatic: true,
    });
    expect(legacy.fromAccountId).toBe('acct-1');

    const rich = accountSwitchRecordSchema.parse({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'antigravity',
      fromAccountId: 'acct-1',
      toAccountId: 'acct-2',
      fromLabel: 'a@example.com',
      toLabel: 'b@example.com',
      machineName: 'Mac',
      summary: 'Handed off after quota limit',
      limitedModel: 'gemini-pro-orchestrator-neon',
      limitReason: 'Individual quota reached',
      automatic: true,
    });
    expect(rich.fromLabel).toBe('a@example.com');
    expect(rich.limitReason).toBe('Individual quota reached');
  });

  test('workerCompactionRecordSchema parses compaction lifecycle payloads', () => {
    const parsed = workerCompactionRecordSchema.parse({
      event: WORKER_COMPACTION_EVENT,
      trigger: 'context_threshold',
      summary: 'Compacted earlier steps.',
      entries: 12,
    });
    expect(parsed.event).toBe('compaction');
    expect(parsed.entries).toBe(12);
  });

  test('systemInputSourceOf recognizes SYSTEM_INPUT.mainCatchUp as main-catch-up', () => {
    expect(systemInputSourceOf({ origin: SYSTEM_INPUT.mainCatchUp })).toBe('main-catch-up');
    expect(systemInputSourceOf({ origin: { kind: 'automation', source: 'main-catch-up' } })).toBe(
      'main-catch-up',
    );
  });
});
