import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountUsageSnapshot } from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import {
  extractRetryAfterMs,
  isUsageRateLimitError,
} from '../src/engine/oar/runner-accounts/quota-refresh-policy.js';
import { RunnerAccountsManager } from '../src/engine/oar/runner-accounts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isoInstant(ms: number) {
  const parsed = utcInstantFromDate(new Date(ms));
  if (parsed === null) throw new Error(`invalid instant ${ms}`);
  return parsed;
}

function buildManager(options: {
  readonly clock: () => number;
  readonly claudeUsage: (
    inst: unknown,
    opts?: { env?: Record<string, string | null | undefined> },
  ) => Promise<AccountUsageSnapshot>;
}) {
  const home = makeTempDir('cairn-quota-sync-');
  const manager = new RunnerAccountsManager({
    home,
    now: options.clock,
    runtimes: {
      claude: {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: '/usr/local/bin/claude',
          version: '2.0.0',
        }),
        authStatus: async (_inst, opts) => {
          if (!opts?.env?.CLAUDE_CONFIG_DIR) return { kind: 'logged_out', source: 'mock' };
          return {
            kind: 'logged_in',
            source: 'mock',
            account: { email: 'claude@example.com', plan: 'pro' },
          };
        },
        accountUsage: options.claudeUsage,
      },
    },
  });
  return { home, manager };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('structured 429 detection and Retry-After extraction', () => {
  test('isUsageRateLimitError detects rate-limit text in structured reason, detail, and plain-object cause', () => {
    expect(
      isUsageRateLimitError({ kind: 'unavailable', reason: 'HTTP 429 Too Many Requests' }),
    ).toBe(true);
    expect(isUsageRateLimitError({ kind: 'error', detail: 'Rate limit exceeded for /usage' })).toBe(
      true,
    );
    expect(
      isUsageRateLimitError({ kind: 'unavailable', cause: { reason: 'throttled by upstream' } }),
    ).toBe(true);
    expect(isUsageRateLimitError({ kind: 'unavailable', reason: 'network_error' })).toBe(false);
    expect(isUsageRateLimitError({ kind: 'unsupported', detail: 'not_implemented' })).toBe(false);
  });

  test('extractRetryAfterMs matches Retry-After headers case-insensitively and traverses plain-object cause', () => {
    const now = Date.UTC(2026, 4, 1, 12, 0, 0);
    expect(extractRetryAfterMs({ headers: { 'RETRY-AFTER': '900' } }, now)).toBe(900_000);
    expect(extractRetryAfterMs({ cause: { headers: { 'Retry-after': '120' } } }, now)).toBe(
      120_000,
    );
    expect(extractRetryAfterMs({ cause: { retryAfter: 45 } }, now)).toBe(45_000);
  });
});

describe('auto-probed quotaSync exposure and structured 429 backoff', () => {
  test('structured 429 with Retry-After exposes rate_limited quotaSync with nextRetryAt on claude snapshot and clears after recovery', async () => {
    let now = Date.UTC(2026, 4, 1, 12, 0, 0);
    let mode: 'rate_limited' | 'ok' = 'rate_limited';
    let usageCalls = 0;
    const { manager } = buildManager({
      clock: () => now,
      claudeUsage: async () => {
        usageCalls += 1;
        if (mode === 'rate_limited') {
          const payload: Extract<AccountUsageSnapshot, { kind: 'unavailable' }> & {
            detail: string;
            headers: Record<string, string>;
          } = {
            kind: 'unavailable',
            reason: 'access_token_expired',
            detail: 'HTTP 429 Too Many Requests',
            headers: { 'RETRY-AFTER': '900' },
          };
          return payload;
        }
        return {
          kind: 'available',
          plan: 'pro',
          rateLimited: false,
          windows: [
            {
              id: '5h',
              label: '5-hour window',
              usedRatio: 0.25,
              resetsAt: isoInstant(now + 4 * 60 * 60_000),
            },
          ],
        };
      },
    });
    const acct = manager.ensureAccount('claude', 'acct-1', 'Claude Primary');
    const snap1 = await manager.snapshot({ forceRefresh: true });
    const entry1 = snap1.claude?.accounts.find((a) => a.id === acct.id);
    expect(usageCalls).toBe(1);
    expect(entry1?.usage).toBeUndefined();
    expect(entry1?.quotaSync).toEqual({
      refreshing: false,
      lastAttemptAt: now,
      nextRetryAt: now + 900_000,
      lastError: 'rate_limited',
    });

    now += 60_000;
    const snap2 = await manager.snapshot({ forceRefresh: false });
    expect(usageCalls).toBe(1);
    const entry2 = snap2.claude?.accounts.find((a) => a.id === acct.id);
    expect(entry2?.quotaSync?.refreshing).toBe(false);
    expect(entry2?.quotaSync?.lastError).toBe('rate_limited');
    expect(entry2?.quotaSync?.nextRetryAt).toBe(Date.UTC(2026, 4, 1, 12, 0, 0) + 900_000);

    mode = 'ok';
    now += 900_000;
    const snap3 = await manager.snapshot({ forceRefresh: false });
    expect(usageCalls).toBe(2);
    const entry3 = snap3.claude?.accounts.find((a) => a.id === acct.id);
    expect(entry3?.usage?.windows).toHaveLength(1);
    expect(entry3?.quotaSync).toEqual({
      refreshing: false,
      lastAttemptAt: now,
    });
  });

  test('non-429 usage probe failures expose truthful non-refreshing quotaSync instead of leaving UI in endless syncing', async () => {
    let now = Date.UTC(2026, 4, 1, 13, 0, 0);
    let outcomeKind: 'reauth' | 'unsupported' | 'throw' = 'reauth';
    const { manager } = buildManager({
      clock: () => now,
      claudeUsage: async () => {
        if (outcomeKind === 'reauth') {
          return { kind: 'reauth_required', reason: 'credentials_missing' };
        }
        if (outcomeKind === 'unsupported') {
          return { kind: 'unsupported', reason: 'quota_unavailable' };
        }
        throw new Error('ECONNRESET');
      },
    });
    const acct = manager.ensureAccount('claude', 'acct-auth', 'Claude Auth');

    const s1 = await manager.snapshot({ forceRefresh: true });
    expect(s1.claude?.accounts.find((a) => a.id === acct.id)?.quotaSync).toEqual({
      refreshing: false,
      lastAttemptAt: now,
      lastError: 'auth',
    });

    outcomeKind = 'unsupported';
    now += 10_000;
    const s2 = await manager.snapshot({ forceRefresh: true });
    expect(s2.claude?.accounts.find((a) => a.id === acct.id)?.quotaSync).toEqual({
      refreshing: false,
      lastAttemptAt: now,
      lastError: 'unsupported',
    });

    outcomeKind = 'throw';
    now += 10_000;
    const s3 = await manager.snapshot({ forceRefresh: true });
    expect(s3.claude?.accounts.find((a) => a.id === acct.id)?.quotaSync).toEqual({
      refreshing: false,
      lastAttemptAt: now,
      lastError: 'failed',
    });
  });
});
