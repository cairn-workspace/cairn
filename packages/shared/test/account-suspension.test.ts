import { describe, expect, it } from 'vitest';
import { accountSuspensionOf } from '../src/models/account-suspension.js';

describe('account-suspension', () => {
  it('returns null for null, undefined, empty, or non-suspension error messages', () => {
    expect(accountSuspensionOf('claude', null)).toBeNull();
    expect(accountSuspensionOf('claude', undefined)).toBeNull();
    expect(accountSuspensionOf('claude', '')).toBeNull();
    expect(accountSuspensionOf('antigravity', 'HTTP 502 upstream gateway error')).toBeNull();
    expect(
      accountSuspensionOf('codex', 'See https://openai.com/appeal for billing questions'),
    ).toBeNull();
  });

  it('matches all provider suspension phrases case-insensitively', () => {
    expect(accountSuspensionOf('claude', 'Error: tos_violation detected')).toEqual({});
    expect(
      accountSuspensionOf('codex', 'Account closed for Violation of Terms of Service.'),
    ).toEqual({});
    expect(
      accountSuspensionOf('codex', 'Suspended due to a violation of the terms of service'),
    ).toEqual({});
    expect(
      accountSuspensionOf('claude', 'This Service Has Been Disabled In This Account by admin'),
    ).toEqual({});
  });

  it('falls back to default appeal page for antigravity and omits appealUrl for other vendors', () => {
    expect(accountSuspensionOf('antigravity', 'TOS_VIOLATION')).toEqual({
      appealUrl: 'https://antigravity.google.com/appeal',
    });

    const claudeResult = accountSuspensionOf('claude', 'TOS_VIOLATION');
    expect(claudeResult).toEqual({});
    expect(Object.keys(claudeResult ?? {})).toEqual([]);
  });

  it('extracts a vendor-owned HTTPS appeal URL and strips trailing punctuation and delimiters', () => {
    expect(
      accountSuspensionOf(
        'claude',
        'TOS_VIOLATION: review policy at https://claude.ai/terms or submit (https://claude.ai/APPEAL/form.,;:)',
      ),
    ).toEqual({
      appealUrl: 'https://claude.ai/APPEAL/form',
    });

    expect(
      accountSuspensionOf(
        'antigravity',
        'Service has been disabled in this account. Appeal at "https://support.google.com/accounts/appeal/123."',
      ),
    ).toEqual({
      appealUrl: 'https://support.google.com/accounts/appeal/123',
    });
  });

  it('rejects non-HTTPS, non-appeal, and cross-vendor or spoofed appeal URLs', () => {
    expect(
      accountSuspensionOf(
        'claude',
        'TOS_VIOLATION: http://claude.ai/appeal and https://evil.example.com/appeal and https://google.com/appeal',
      ),
    ).toEqual({});

    expect(
      accountSuspensionOf(
        'antigravity',
        'TOS_VIOLATION: https://phishing.example.com/appeal and https://google.com/help',
      ),
    ).toEqual({
      appealUrl: 'https://antigravity.google.com/appeal',
    });
  });
});
