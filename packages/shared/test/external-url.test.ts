import { describe, expect, it } from 'vitest';
import {
  accountLoginEventSchema,
  antigravityMachineLoginStartResponseSchema,
  githubConnectionDeviceStartSchema,
  isVendorLoginUrl,
  machineAccountLoginEventBodySchema,
  mcpOAuthRelayStartResponseSchema,
  parseHttpsUrl,
} from '../src/index.js';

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
    const relay = {
      flowId: 'a'.repeat(32),
      expiresAt: 1,
      callback: {},
    };
    expect(
      mcpOAuthRelayStartResponseSchema
        .safeParse({ ...relay, authorizationUrl: 'javascript:1' })
        .error?.issues.some((i) => i.path[0] === 'authorizationUrl'),
    ).toBe(true);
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
