import { describe, expect, test } from 'vitest';
import {
  parseQuotaResetAt,
  parseQuotaResetsAtMs,
  parseQuotaResumeMs,
  parseRetryAfterMs,
  parseRetryDelayMs,
  QUOTA_RESUME_MAX_MS,
  RETRY_AFTER_MAX_MS,
  scanFailureText,
} from '../src/protocol/task-failure-timing.js';

const NOW = Date.UTC(2026, 11, 31, 6, 0, 0);
const resetPhrase = (prep: 'at' | 'in', value: string): string => ['resets', prep, value].join(' ');

describe('scanFailureText & parseRetryAfterMs', () => {
  test('truncates only above 8_192 characters', () => {
    const exact = 'a'.repeat(8_192);
    const over = `${exact}tail`;
    expect(scanFailureText(exact)).toBe(exact);
    expect(scanFailureText(over)).toBe(exact);
    expect(parseRetryAfterMs(`${exact} retry-after: 30s`)).toBeNull();
  });

  test('parses retry-after units and enforces positive and 24h ceiling bounds', () => {
    expect(parseRetryAfterMs('Retry-After: 45')).toBe(45_000);
    expect(parseRetryAfterMs('retry_after=250ms')).toBe(250);
    expect(parseRetryAfterMs('retry after 500 msecs')).toBe(500);
    expect(parseRetryAfterMs('retry-after: 2 mins')).toBe(120_000);
    expect(parseRetryAfterMs('retry-after: 3 hours')).toBe(10_800_000);
    expect(parseRetryAfterMs('retry-after: 24h')).toBe(RETRY_AFTER_MAX_MS);
    expect(parseRetryAfterMs('retry-after: 86401s')).toBeNull();
    expect(parseRetryAfterMs('retry-after: 0s')).toBeNull();
    expect(parseRetryAfterMs('no header present')).toBeNull();
  });
});

describe('parseQuotaResetAt', () => {
  test('parses UTC/GMT offset timestamps, ISO-8601, epoch seconds/ms, and HTTP dates', () => {
    expect(parseQuotaResetAt('quota resets 2026-12-31 15:30:10 UTC+8', NOW)).toBe(
      Date.UTC(2026, 11, 31, 7, 30, 10),
    );
    expect(parseQuotaResetAt('quota resets 2026-12-31 02:00 UTC-05:30', NOW)).toBe(
      Date.UTC(2026, 11, 31, 7, 30, 0),
    );
    expect(parseQuotaResetAt('quota resets 2026-12-31 05:00 UTC', NOW)).toBeNull();

    expect(parseQuotaResetAt(resetPhrase('at', '2026-12-31T08:15:00Z'), NOW)).toBe(
      Date.UTC(2026, 11, 31, 8, 15, 0),
    );
    expect(parseQuotaResetAt('available at 2027-01-02T08:15:00Z', NOW)).toBeNull();

    const targetSec = Math.floor((NOW + 90_000) / 1_000);
    expect(parseQuotaResetAt(`"resets_at": ${targetSec}`, NOW)).toBe(targetSec * 1_000);
    expect(parseQuotaResetAt(`resetsAt=${NOW + 120_000}`, NOW)).toBe(NOW + 120_000);

    expect(parseQuotaResetAt('Retry-After: Thu, 31 Dec 2026 09:00:00 GMT', NOW)).toBe(
      Date.UTC(2026, 11, 31, 9, 0, 0),
    );
  });

  test('parses UTC clock times with am/pm conversion and next-day rollover', () => {
    expect(parseQuotaResetAt(resetPhrase('at', '3pm UTC'), NOW)).toBe(
      Date.UTC(2026, 11, 31, 15, 0, 0),
    );
    expect(parseQuotaResetAt('until 12am UTC', NOW)).toBe(Date.UTC(2027, 0, 1, 0, 0, 0));
    expect(parseQuotaResetAt('after 05:30 GMT', NOW)).toBe(Date.UTC(2027, 0, 1, 5, 30, 0));
    expect(parseQuotaResetAt(resetPhrase('at', '25:00 UTC'), NOW)).toBeNull();
    expect(parseQuotaResetAt(resetPhrase('at', '9 UTC'), NOW)).toBeNull();
  });

  test('parses zoned local date-and-clock expressions including meridiem and year rollover', () => {
    expect(
      parseQuotaResetAt(
        '额度将于 12月31日 下午3:30 重置',
        NOW,
        RETRY_AFTER_MAX_MS,
        'Asia/Shanghai',
      ),
    ).toBe(Date.UTC(2026, 11, 31, 7, 30, 0));
    expect(
      parseQuotaResetAt(
        '额度将于 1月1日 凌晨12:15 重置',
        NOW,
        QUOTA_RESUME_MAX_MS,
        'Asia/Shanghai',
      ),
    ).toBe(Date.UTC(2026, 11, 31, 16, 15, 0));
    expect(
      parseQuotaResetAt(
        '额度将于 2027年1月2日 09:00 重置',
        NOW,
        QUOTA_RESUME_MAX_MS,
        'Asia/Shanghai',
      ),
    ).toBe(Date.UTC(2027, 0, 2, 1, 0, 0));
    expect(
      parseQuotaResetAt('额度将于 13月1日 09:00 重置', NOW, QUOTA_RESUME_MAX_MS, 'Asia/Shanghai'),
    ).toBeNull();
  });
});

describe('parseRetryDelayMs, parseQuotaResetsAtMs, & parseQuotaResumeMs', () => {
  test('prefers retry-after-ms, then retry-after, natural delay, and resetAt fallback', () => {
    expect(parseRetryDelayMs('retry-after-ms: 750; retry-after: 10s', NOW)).toBe(750);
    expect(parseRetryDelayMs('try again in 1h 30m 15s', NOW)).toBe(5_415_000);
    expect(parseRetryDelayMs('wait in 400ms', NOW)).toBe(400);
    expect(parseRetryDelayMs(resetPhrase('in', '2 days'), NOW)).toBeNull();
    expect(parseRetryDelayMs(resetPhrase('at', '2026-12-31T06:00:00.200Z'), NOW)).toBe(1_000);
    expect(parseRetryDelayMs('try again in a moment', NOW)).toBeNull();
  });

  test('supports 31-day quota horizon for resetsAtMs and resumeMs', () => {
    expect(parseQuotaResetsAtMs(resetPhrase('in', '3 days 2 hours'), NOW)).toBe(
      NOW + (3 * 86_400_000 + 2 * 3_600_000),
    );
    expect(parseQuotaResetsAtMs(resetPhrase('in', '32 days'), NOW)).toBeNull();
    expect(parseQuotaResumeMs(resetPhrase('at', '2027-01-05T06:00:00Z'), NOW)).toBe(5 * 86_400_000);
    expect(parseQuotaResumeMs('额度将于 12月31日 下午3:30 重置', NOW, 'Asia/Shanghai')).toBe(
      90 * 60_000,
    );
    expect(parseQuotaResumeMs('retry-after: 20s', NOW)).toBe(20_000);
    expect(parseQuotaResumeMs('unknown error', NOW)).toBeNull();
  });

  test('parses Doubao monthly allowance reset to next month and 7-day free notice reset time', () => {
    const dec15 = Date.UTC(2026, 11, 15, 2, 0, 0);
    expect(
      parseQuotaResetsAtMs(
        '本月额度已用完。升级到标准套餐畅享更多额度。[升级正式订阅](https://www.doubao.com/member/subscription?source=cli)',
        dec15,
        'Asia/Shanghai',
      ),
    ).toBe(Date.UTC(2026, 11, 31, 16, 0, 0));

    const dec1 = Date.UTC(2026, 11, 1, 2, 0, 0);
    expect(
      parseQuotaResetsAtMs('近 7 天免费额度已用完，预计12月5日 04:20 恢复', dec1, 'Asia/Shanghai'),
    ).toBe(Date.UTC(2026, 11, 4, 20, 20, 0));
  });
});
