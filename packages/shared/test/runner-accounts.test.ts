import { describe, expect, it } from 'vitest';
import {
  OAR_RUNNER_ACCOUNT_VENDORS,
  OAR_SERVER_ONLY_ACCOUNT_VENDORS,
} from '../src/contracts/oar-harnesses.js';
import {
  ACCOUNT_SWITCH_EVENT,
  ACCOUNT_SWITCHED_KIND,
  ACCOUNT_VENDOR_NAMES,
  ACCOUNT_VENDORS,
  ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE,
  accountSwitchedContentSchema,
  accountSwitchRecordSchema,
  accountVendorReportsQuota,
  accountVendorShowsQuota,
  accountVendorSignsInOncePerRunner,
  DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS,
  isAccountVendor,
  isQuotaOrRateLimitError,
  oarSessionAccountSchema,
  QUOTA_EXHAUSTED_KIND,
  quotaExhaustedContentSchema,
  quotaResetsAtOf,
} from '../src/models/runner-accounts.js';
import { machineAccountLoginEventBodySchema } from '../src/protocol/machine-wire.js';
import { accountLoginPayloadSchema } from '../src/protocol/sse.js';

describe('runner-accounts', () => {
  it('validates account vendors and maps vendor names', () => {
    for (const vendor of ACCOUNT_VENDORS) {
      expect(isAccountVendor(vendor)).toBe(true);
      expect(ACCOUNT_VENDOR_NAMES[vendor].length).toBeGreaterThan(0);
    }
    expect(isAccountVendor('unknown')).toBe(false);
    expect(isAccountVendor('')).toBe(false);
    expect(isAccountVendor(null)).toBe(false);
    expect(isAccountVendor(undefined)).toBe(false);

    expect(isAccountVendor('codebuddy')).toBe(true);
    expect(accountVendorReportsQuota('codebuddy')).toBe(true);
    expect(ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE).not.toContain('codebuddy');
    expect(accountVendorReportsQuota('doubao')).toBe(true);
    expect(ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE).not.toContain('doubao');
    expect(ACCOUNT_VENDOR_NAMES.codebuddy).toBe('CodeBuddy');
    expect(DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS).toBe(5 * 60 * 60 * 1000);
  });

  it('validates session account and switch schemas', () => {
    expect(oarSessionAccountSchema.parse({ vendor: 'claude', accountId: 'acct-1' })).toEqual({
      vendor: 'claude',
      accountId: 'acct-1',
    });
    expect(() => oarSessionAccountSchema.parse({ vendor: 'claude', accountId: '' })).toThrow();

    const switchRecord = accountSwitchRecordSchema.parse({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'codex',
      fromAccountId: 'a1',
      toAccountId: 'a2',
      automatic: true,
    });
    expect(switchRecord.state).toBe('switched');

    const switchedRow = accountSwitchedContentSchema.parse({
      kind: ACCOUNT_SWITCHED_KIND,
      machineId: 'm1',
      machineName: 'MacBook',
      vendor: 'claude',
      fromLabel: 'Work',
      toLabel: 'Personal',
      automatic: false,
      moved: 2,
    });
    expect(switchedRow.moved).toBe(2);

    const recap = {
      windowHours: 5,
      totalTokens: 1_420_000,
      consumerCount: 18,
      accounts: [
        {
          accountId: 'acct-work',
          label: 'Work',
          identity: 'work@example.com',
          windowName: '5h',
          usedPercent: 100,
          resetsAt: '2026-12-23T14:20:00.000Z',
          weeklyLeftPercent: 38,
        },
      ],
      topConsumers: [
        {
          kind: 'task' as const,
          id: 't1',
          title: 'Task A',
          seqNum: 101,
          model: 'claude/claude-opus-4-6',
          input: 100,
          output: 50,
          cacheRead: 850,
          cacheWrite: 0,
          totalTokens: 1000,
          sharePercent: 54,
        },
      ],
      nextAccountLabel: 'Personal',
      nextAccountLeftPercent: 82,
    };

    expect(
      accountSwitchedContentSchema.parse({
        kind: ACCOUNT_SWITCHED_KIND,
        machineId: 'm1',
        machineName: 'MacBook',
        vendor: 'claude',
        fromLabel: 'Work',
        toLabel: 'Personal',
        automatic: true,
        moved: 2,
        recap,
      }).recap?.totalTokens,
    ).toBe(1_420_000);

    expect(
      quotaExhaustedContentSchema.parse({
        kind: QUOTA_EXHAUSTED_KIND,
        machineId: 'm1',
        machineName: 'MacBook',
        vendor: 'claude',
        pausedTasks: 2,
        earliestResetAt: '2026-12-23T14:20:00.000Z',
        recap,
      }).pausedTasks,
    ).toBe(2);
  });

  it('classifies structured quota and rate-limit failures while prioritizing auth failures', () => {
    expect(isQuotaOrRateLimitError(null)).toBe(false);
    expect(isQuotaOrRateLimitError(undefined)).toBe(false);
    expect(isQuotaOrRateLimitError('quota')).toBe(false);
    expect(isQuotaOrRateLimitError(429)).toBe(false);
    expect(isQuotaOrRateLimitError(['quota'])).toBe(false);

    expect(
      isQuotaOrRateLimitError({
        failure: 'auth',
        status: 429,
        message: 'quota exceeded',
      }),
    ).toBe(false);
    expect(
      isQuotaOrRateLimitError({
        outcome: { failure: 'auth', code: 'rate_limited' },
        status: 429,
      }),
    ).toBe(false);

    expect(isQuotaOrRateLimitError({ failure: 'quota' })).toBe(true);
    expect(isQuotaOrRateLimitError({ failure: 'rate_limited' })).toBe(true);
    expect(isQuotaOrRateLimitError({ outcome: 'rate_limited' })).toBe(true);
    expect(isQuotaOrRateLimitError({ code: 'quota' })).toBe(true);
    expect(isQuotaOrRateLimitError({ code: 'rate_limited' })).toBe(true);
    expect(isQuotaOrRateLimitError({ status: 429 })).toBe(true);
    expect(isQuotaOrRateLimitError({ outcome: { failure: 'quota' } })).toBe(true);
    expect(isQuotaOrRateLimitError({ outcome: { failure: 'rate_limited' } })).toBe(true);
    expect(isQuotaOrRateLimitError({ outcome: { code: 'quota' } })).toBe(true);
    expect(isQuotaOrRateLimitError({ outcome: { code: 'rate_limited' } })).toBe(true);

    expect(
      isQuotaOrRateLimitError({
        failure: 'timeout',
        status: 500,
        outcome: { failure: 'unknown', code: 'internal' },
      }),
    ).toBe(false);
    expect(isQuotaOrRateLimitError(Object.create({ failure: 'quota' }))).toBe(false);
  });

  it('matches free-text quota and rate-limit patterns without false positives', () => {
    expect(isQuotaOrRateLimitError({ reason: 'Monthly quota exhausted' })).toBe(true);
    expect(isQuotaOrRateLimitError({ message: 'HTTP 429 Too Many Requests' })).toBe(true);
    expect(isQuotaOrRateLimitError({ error: 'API rate-limit triggered' })).toBe(true);
    expect(isQuotaOrRateLimitError({ code: 'Usage limit exceeded for plan' })).toBe(true);

    expect(
      isQuotaOrRateLimitError({
        reason: 'Failed to generate response',
        message: 12345,
        error: null,
      }),
    ).toBe(false);
    expect(isQuotaOrRateLimitError({})).toBe(false);
  });

  it('extracts reset epoch timestamps across supported field aliases', () => {
    expect(quotaResetsAtOf(null)).toBeNull();
    expect(quotaResetsAtOf(['2026-01-01T00:00:00Z'])).toBeNull();
    expect(quotaResetsAtOf({})).toBeNull();

    expect(quotaResetsAtOf({ resetsAt: 1700000000123.9 })).toBe(1700000000123);
    expect(
      quotaResetsAtOf({
        resetsAt: Number.NaN,
        retryAt: 1700000000500,
      }),
    ).toBe(1700000000500);
    expect(
      quotaResetsAtOf({
        resetsAt: Number.POSITIVE_INFINITY,
        resumesAt: '2026-12-16T05:00:00.000Z',
      }),
    ).toBe(Date.parse('2026-12-16T05:00:00.000Z'));
    expect(
      quotaResetsAtOf({
        resumesAt: 'not-a-date',
        resetAt: '2026-12-16T06:00:00.000Z',
      }),
    ).toBe(Date.parse('2026-12-16T06:00:00.000Z'));
    expect(quotaResetsAtOf({ retry_at: 1700000000999 })).toBe(1700000000999);
    expect(quotaResetsAtOf({ resetsAt: 'invalid-date' })).toBeNull();
  });

  it('reads a relative reset duration out of the provider text', () => {
    const now = Date.UTC(2026, 11, 18, 6, 0, 0);
    const day = 24 * 60 * 60_000;
    const hour = 60 * 60_000;
    const monthly = (when: string) =>
      `429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in ${when}). To keep going now, turn on Use balance."}`;

    expect(quotaResetsAtOf({ failure: 'quota', reason: monthly('10d 2h') }, now)).toBe(
      now + 10 * day + 2 * hour,
    );
    expect(quotaResetsAtOf({ message: monthly('3h 20m') }, now)).toBe(now + 3 * hour + 20 * 60_000);
    expect(quotaResetsAtOf({ reason: monthly('45m') }, now)).toBe(now + 45 * 60_000);
    expect(quotaResetsAtOf({ reason: monthly('10d 2h'), resetsAt: now + hour }, now)).toBe(
      now + hour,
    );
    expect(quotaResetsAtOf({ reason: 'usage limit reached, try again later' }, now)).toBeNull();
  });

  it('reads the absolute reset time out of a CodeBuddy quota message in Chinese', () => {
    const now = Date.UTC(2026, 11, 18, 17, 0, 0);
    const reason =
      'Quota exceeded: 429 您的使用量已超出频率限制，将在 2026-12-19 18:12:59 UTC+8 重置，您也可以切换其他模型继续使用。';
    const resetAt = Date.UTC(2026, 11, 19, 10, 12, 59);

    expect(quotaResetsAtOf({ failure: 'quota', status: 429, reason }, now)).toBe(resetAt);
    expect(quotaResetsAtOf({ message: reason }, now)).toBe(resetAt);
    expect(quotaResetsAtOf({ reason, resetsAt: now + 60_000 }, now)).toBe(now + 60_000);
  });

  it('reads absolute reset times in the English forms vendors use', () => {
    const now = Date.UTC(2026, 11, 18, 17, 0, 0);
    const at = Date.UTC(2026, 11, 19, 6, 30, 0);

    expect(
      quotaResetsAtOf({ reason: 'Usage limit reached; resets 2026-12-19T06:30:00Z' }, now),
    ).toBe(at);
    expect(quotaResetsAtOf({ reason: 'quota exhausted until 2026-12-19 14:30 UTC+8' }, now)).toBe(
      at,
    );
    expect(quotaResetsAtOf({ reason: 'quota exhausted until 2026-12-19 06:30:00 UTC' }, now)).toBe(
      at,
    );
    expect(
      quotaResetsAtOf({ reason: 'quota exhausted until 2026-12-18 01:00 UTC' }, now),
    ).toBeNull();
  });
});

describe('Doubao account vendor and phone-scan login', () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('is a runner account vendor signed in once per OS user with a quota source', () => {
    expect(isAccountVendor('doubao')).toBe(true);
    expect(ACCOUNT_VENDOR_NAMES.doubao).toBe('豆包');
    expect(accountVendorSignsInOncePerRunner('doubao')).toBe(true);
    expect(accountVendorReportsQuota('doubao')).toBe(true);
    expect(OAR_RUNNER_ACCOUNT_VENDORS).toContain('doubao');
    expect(OAR_SERVER_ONLY_ACCOUNT_VENDORS).not.toContain('doubao');
  });

  it('carries the scan QR PNG on the runner event and the SSE payload', () => {
    const event = { loginId: 'l1', vendor: 'doubao', state: 'scan', qr: png };
    expect(machineAccountLoginEventBodySchema.parse(event)).toEqual(event);
    expect(accountLoginPayloadSchema.parse({ ...event, machineId: 'mach_12345678' }).qr).toBe(png);
  });

  it('rejects a QR that is not a bounded PNG', () => {
    const base = { loginId: 'l1', vendor: 'doubao', state: 'scan' };
    const notPng = Buffer.from('GIF89a-not-a-png-image-at-all').toString('base64');
    expect(machineAccountLoginEventBodySchema.safeParse({ ...base, qr: notPng }).success).toBe(
      false,
    );
    const oversize = `iVBORw0KGgo${'A'.repeat(65536)}`;
    expect(machineAccountLoginEventBodySchema.safeParse({ ...base, qr: oversize }).success).toBe(
      false,
    );
  });
});

describe('machine capabilities account slots', () => {
  it('keeps every account vendor a runner reports through the capabilities parse', async () => {
    const { machineAccountsCapabilitiesSchema } = await import(
      '../src/protocol/machine-capabilities.js'
    );
    const reported = Object.fromEntries(
      ACCOUNT_VENDORS.map((vendor) => [vendor, { activeAccountId: null, accounts: [] }]),
    );
    expect(Object.keys(machineAccountsCapabilitiesSchema.parse(reported)).sort()).toEqual(
      [...ACCOUNT_VENDORS].sort(),
    );
  });
});

describe('P1 Coding Plan and subscription account vendors (#6490)', () => {
  it('registers all 7 P1 vendors with explicit login-only quota semantics and harness/server classification', async () => {
    const { ACCOUNT_COPY_MODE, ACCOUNT_VENDOR_NAMES, PROVIDER_SOLD_BY, accountVendorReportsQuota } =
      await import('../src/models/runner-accounts.js');
    const { OAR_HARNESS_ACCOUNT_VENDORS, accountVendorOfHarnessRuntime } = await import(
      '../src/contracts/oar-harnesses.js'
    );

    const p1HarnessVendors = [
      'cursor',
      'qwen',
      'kimi',
      'minimax-code',
      'qoder',
      'factory',
    ] as const;
    const p1QuotaVendors = new Set<string>(['kimi', 'minimax-code', 'factory']);
    for (const vendor of p1HarnessVendors) {
      expect(isAccountVendor(vendor)).toBe(true);
      expect(ACCOUNT_VENDOR_NAMES[vendor as keyof typeof ACCOUNT_VENDOR_NAMES]).toBeTruthy();
      expect(ACCOUNT_COPY_MODE[vendor as keyof typeof ACCOUNT_COPY_MODE]).toBe('sign-in');
      expect(accountVendorReportsQuota(vendor as never)).toBe(p1QuotaVendors.has(vendor));
      expect(OAR_HARNESS_ACCOUNT_VENDORS).toContain(vendor);
      expect(OAR_RUNNER_ACCOUNT_VENDORS).toContain(vendor);
    }
    expect(accountVendorReportsQuota('grok')).toBe(true);
    expect(ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE).not.toContain('minimax-code');
    expect(ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE).not.toContain('kimi');
    expect(ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE).not.toContain('grok');
    expect(ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE).not.toContain('factory');

    expect(isAccountVendor('z-ai')).toBe(true);
    expect(ACCOUNT_VENDOR_NAMES['z-ai' as keyof typeof ACCOUNT_VENDOR_NAMES]).toBeTruthy();
    expect(ACCOUNT_COPY_MODE['z-ai' as keyof typeof ACCOUNT_COPY_MODE]).toBe('sign-in');
    expect(accountVendorReportsQuota('z-ai' as never)).toBe(false);
    expect(OAR_SERVER_ONLY_ACCOUNT_VENDORS).toContain('z-ai');

    expect(PROVIDER_SOLD_BY['kimi-coding']).toBe('kimi');
    expect(PROVIDER_SOLD_BY['qwen-token-plan']).toBe('qwen');
    expect(PROVIDER_SOLD_BY['qwen-token-plan-cn']).toBe('qwen');
    expect(PROVIDER_SOLD_BY['qwen-token-plan-individual']).toBe('qwen');
    expect(PROVIDER_SOLD_BY['z-ai-coding-cn']).toBe('z-ai');

    expect(accountVendorOfHarnessRuntime('kimi-coding')).toBe('kimi');
    expect(accountVendorOfHarnessRuntime('qwen-token-plan')).toBe('qwen');
    expect(accountVendorOfHarnessRuntime('mcode')).toBe('minimax-code');
    expect(accountVendorOfHarnessRuntime('qodercli')).toBe('qoder');
    expect(accountVendorOfHarnessRuntime('droid')).toBe('factory');
  });

  it('people see the quota of a vendor that reports it, except CodeBuddy and Doubao', () => {
    for (const vendor of ACCOUNT_VENDORS) {
      const hidden = vendor === 'codebuddy' || vendor === 'doubao';
      expect(accountVendorShowsQuota(vendor), vendor).toBe(
        accountVendorReportsQuota(vendor) && !hidden,
      );
    }
  });
});
