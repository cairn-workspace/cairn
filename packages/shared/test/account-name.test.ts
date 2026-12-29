import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_NAME_MAX_LENGTH,
  distinctAccountName,
  extractJwtAccountName,
  sanitizeAccountName,
  subscriptionDisplayName,
} from '../src/models/account-name.js';

function makeJwt(payload: unknown): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('account-name helpers', () => {
  it('sanitizes control characters and rejects credential-like prefixes', () => {
    expect(sanitizeAccountName('  ian@example.com\n\u001b[31m  ')).toBe('ian@example.com');
    expect(sanitizeAccountName('   ')).toBeNull();
    expect(sanitizeAccountName('sk-ant-oat01-secret')).toBeNull();
    expect(sanitizeAccountName('AIzaSyFakeSecret')).toBeNull();
    expect(sanitizeAccountName('eyJhbGciOiJIUzI1NiJ9')).toBeNull();
    expect(sanitizeAccountName('ya29.a0AfH6SMBxFakeGoogleAccessToken')).toBeNull();
    expect(sanitizeAccountName('1//04FakeGoogleRefreshToken123456')).toBeNull();
    expect(sanitizeAccountName('v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
    expect(sanitizeAccountName('cairn-sb1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
    expect(sanitizeAccountName('user sk-ant-oat01-1234567890abcdefghij')).toBeNull();
    expect(sanitizeAccountName(`a${'x'.repeat(250)}`)).toHaveLength(ACCOUNT_NAME_MAX_LENGTH);
  });

  it('extracts email or username from JWT payload safely without failing on invalid tokens', () => {
    expect(extractJwtAccountName(makeJwt({ email: 'ian@example.com' }))).toBe('ian@example.com');
    expect(
      extractJwtAccountName(makeJwt({ 'https://api.openai.com/profile': { email: 'u@oai.test' } })),
    ).toBe('u@oai.test');
    expect(extractJwtAccountName('not-a-jwt')).toBeNull();
    expect(extractJwtAccountName('a.!!!.c')).toBeNull();
  });

  it('deduplicates display name when label already includes accountName', () => {
    expect(distinctAccountName('Claude (Ian@Example.com)', 'ian@example.com')).toBeNull();
    expect(subscriptionDisplayName('Claude', 'ian@example.com')).toBe('Claude (ian@example.com)');
    expect(subscriptionDisplayName('Claude (ian@example.com)', 'ian@example.com')).toBe(
      'Claude (ian@example.com)',
    );
  });
});
