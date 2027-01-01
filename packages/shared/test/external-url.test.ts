import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  accountLoginEventSchema,
  antigravityMachineLoginStartResponseSchema,
  githubConnectionDeviceStartSchema,
  isVendorLoginUrl,
  machineAccountLoginEventBodySchema,
  parseHttpsUrl,
} from '../src/index.js';
import {
  addVendorLoginUrlIssue,
  EXTERNAL_URL_MAX_CHARS,
  httpsUrlSchema,
  vendorLoginUrlSchema,
} from '../src/tools/external-url.js';

const UNSAFE = [
  'javascript:alert(document.cookie)',
  'JaVaScRiPt:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'file:///etc/passwd',
  'http://claude.ai/oauth/authorize?x=1',
  'https://user:pass@claude.ai/oauth/authorize',
  'blob:https://claude.ai/123',
  'not a url',
  '',
];

describe('parseHttpsUrl', () => {
  it.each(UNSAFE)('rejects %s', (value) => {
    expect(parseHttpsUrl(value)).toBeNull();
  });
  it('accepts an https URL', () => {
    expect(parseHttpsUrl('https://claude.ai/oauth/authorize?x=1')?.hostname).toBe('claude.ai');
  });
});

describe('isVendorLoginUrl', () => {
  it('pins a known vendor to its own hosts', () => {
    expect(isVendorLoginUrl('claude', 'https://claude.ai/oauth/authorize?x=1')).toBe(true);
    expect(isVendorLoginUrl('claude', 'https://platform.claude.com/oauth/authorize')).toBe(true);
    expect(isVendorLoginUrl('claude', 'https://claude.ai.evil.example/oauth/authorize')).toBe(
      false,
    );
    expect(isVendorLoginUrl('claude', 'https://evilclaude.ai/oauth/authorize')).toBe(false);
    expect(isVendorLoginUrl('codex', 'https://auth.openai.com/codex/device')).toBe(true);
    expect(isVendorLoginUrl('copilot', 'https://github.com/login/device')).toBe(true);
    expect(isVendorLoginUrl('xai', 'https://accounts.x.ai/oauth2/device')).toBe(true);
  });
  it('requires https for a vendor whose host is not known', () => {
    expect(isVendorLoginUrl('devin', 'https://app.devin.ai/login')).toBe(true);
    expect(isVendorLoginUrl('devin', 'javascript:alert(1)')).toBe(false);
    expect(isVendorLoginUrl('opencode', 'http://opencode.ai/auth')).toBe(false);
  });
});

describe('account sign-in events', () => {
  const base = { loginId: 'L1', vendor: 'claude', state: 'open-url' } as const;
  it.each(UNSAFE.filter((u) => u !== ''))('machine wire rejects url %s', (url) => {
    expect(machineAccountLoginEventBodySchema.safeParse({ ...base, url }).success).toBe(false);
  });
  it('machine wire rejects a lookalike host for a known vendor', () => {
    const url = 'https://claude.ai.evil.example/oauth/authorize';
    expect(machineAccountLoginEventBodySchema.safeParse({ ...base, url }).success).toBe(false);
  });
  it('machine wire keeps a valid vendor https URL and events without a URL', () => {
    const url = 'https://claude.ai/oauth/authorize?code=true&client_id=x';
    expect(machineAccountLoginEventBodySchema.safeParse({ ...base, url }).success).toBe(true);
    expect(
      machineAccountLoginEventBodySchema.safeParse({ ...base, state: 'starting' }).success,
    ).toBe(true);
  });
  it('the stream event to the web is held to the same rule', () => {
    const event = { ...base, type: 'account_login', machineId: 'm_1' };
    expect(
      accountLoginEventSchema.safeParse({ ...event, url: 'javascript:alert(1)' }).success,
    ).toBe(false);
    expect(
      accountLoginEventSchema.safeParse({ ...event, url: 'https://claude.ai/oauth/authorize?x=1' })
        .success,
    ).toBe(true);
  });
  it('antigravity auth URLs must be https on a Google host', () => {
    const start = (authUrl: string) =>
      antigravityMachineLoginStartResponseSchema.safeParse({
        loginId: 'a'.repeat(32),
        status: 'awaiting_code',
        authUrl,
      }).success;
    expect(start('javascript:alert(1)')).toBe(false);
    expect(start('https://evil.example/o/oauth2/auth')).toBe(false);
    expect(start('https://accounts.google.com/o/oauth2/auth?client_id=x')).toBe(true);
  });
});

describe('other vendor-supplied links the web opens', () => {
  it('rejects non-https authorization and verification URLs', () => {
    const device = { attemptId: 'a', userCode: 'X', intervalSeconds: 5, expiresInSeconds: 900 };
    expect(
      githubConnectionDeviceStartSchema.safeParse({
        ...device,
        verificationUri: 'data:text/html,x',
      }).success,
    ).toBe(false);
    expect(
      githubConnectionDeviceStartSchema.safeParse({
        ...device,
        verificationUri: 'https://github.com/login/device',
      }).success,
    ).toBe(true);
  });
});

describe('external-url boundary and schema contracts', () => {
  it('enforces EXTERNAL_URL_MAX_CHARS boundary, credential-free https URLs, and httpsUrlSchema messages', () => {
    expect(EXTERNAL_URL_MAX_CHARS).toBe(4096);

    const exactBoundary = `https://example.com/${'a'.repeat(EXTERNAL_URL_MAX_CHARS - 'https://example.com/'.length)}`;
    expect(exactBoundary.length).toBe(EXTERNAL_URL_MAX_CHARS);
    expect(parseHttpsUrl(exactBoundary)?.hostname).toBe('example.com');
    expect(parseHttpsUrl(`${exactBoundary}b`)).toBeNull();

    for (const invalid of [
      null,
      undefined,
      123,
      {},
      'https://user@example.com',
      'https://:pass@example.com',
    ]) {
      expect(parseHttpsUrl(invalid)).toBeNull();
    }

    expect(httpsUrlSchema.safeParse(exactBoundary).success).toBe(true);
    expect(httpsUrlSchema.safeParse(`${exactBoundary}b`).success).toBe(false);
    const bad = httpsUrlSchema.safeParse('http://example.com');
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues[0]?.message).toBe('must be an https URL');
    }
  });

  it('enforces grok, chatgpt, antigravity.google domains and vendorLoginUrlSchema/addVendorLoginUrlIssue errors', () => {
    expect(isVendorLoginUrl('codex', 'https://chatgpt.com/auth')).toBe(true);
    expect(isVendorLoginUrl('grok', 'https://grok.com/sign-in')).toBe(true);
    expect(isVendorLoginUrl('grok', 'https://accounts.x.ai/sign-in')).toBe(true);
    expect(isVendorLoginUrl('grok', 'https://evilgrok.com/sign-in')).toBe(false);
    expect(isVendorLoginUrl('antigravity', 'https://antigravity.google/auth')).toBe(true);
    expect(isVendorLoginUrl('copilot', 'https://evilgithub.com/login')).toBe(false);

    const claudeSchema = vendorLoginUrlSchema('claude');
    expect(claudeSchema.safeParse('https://claude.ai/oauth').success).toBe(true);
    const badClaude = claudeSchema.safeParse('https://evil.example/oauth');
    expect(badClaude.success).toBe(false);
    if (!badClaude.success) {
      expect(badClaude.error.issues[0]?.message).toBe('must be an https claude sign-in URL');
    }

    const eventSchema = z
      .object({
        vendor: z.enum(['claude', 'copilot', 'doubao']),
        url: z.string().optional(),
      })
      .superRefine((event, ctx) => {
        addVendorLoginUrlIssue(event, ctx);
      });

    expect(eventSchema.safeParse({ vendor: 'claude' }).success).toBe(true);
    const badEvent = eventSchema.safeParse({
      vendor: 'copilot',
      url: 'https://evilgithub.com/login',
    });
    expect(badEvent.success).toBe(false);
    if (!badEvent.success) {
      expect(badEvent.error.issues).toEqual([
        expect.objectContaining({
          code: 'custom',
          path: ['url'],
          message: 'must be an https copilot sign-in URL',
        }),
      ]);
    }
  });
});
