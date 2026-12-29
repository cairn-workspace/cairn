import { describe, expect, it } from 'vitest';
import {
  extractAntigravityAuthCode,
  extractAntigravityAuthUrlFromOutput,
  validateAntigravityAuthUrl,
} from '../src/models/antigravity-login-url.js';

const VALID_AUTH_URL =
  'https://accounts.google.com/o/oauth2/auth?client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid+email&state=abc123xyz';

describe('antigravity-login-url', () => {
  it('accepts official Google OAuth URL with antigravity callback and rejects untrusted hosts/params', () => {
    expect(validateAntigravityAuthUrl(`  ${VALID_AUTH_URL}  `)).toBe(VALID_AUTH_URL);
    expect(
      validateAntigravityAuthUrl(
        'http://accounts.google.com/o/oauth2/auth?client_id=1&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s',
      ),
    ).toBeNull();
    expect(
      validateAntigravityAuthUrl(
        'https://evil.example/o/oauth2/auth?client_id=1&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s',
      ),
    ).toBeNull();
    expect(
      validateAntigravityAuthUrl(
        'https://accounts.google.com/o/oauth2/auth?client_id=1&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&response_type=code&state=s',
      ),
    ).toBeNull();
    expect(
      validateAntigravityAuthUrl(
        'https://accounts.google.com:8443/o/oauth2/auth?client_id=1&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s',
      ),
    ).toBeNull();
    expect(
      validateAntigravityAuthUrl(
        'https://accounts.google.com/o/oauth2/auth?client_id=1&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=token&state=s',
      ),
    ).toBeNull();
    expect(
      validateAntigravityAuthUrl(
        'https://accounts.google.com/o/oauth2/auth?client_id=1&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&response_type=code&state=s',
      ),
    ).toBeNull();
    expect(validateAntigravityAuthUrl('javascript:alert(1)')).toBeNull();
  });

  it('extracts official Google OAuth URL from noisy CLI output', () => {
    const cliText = `Open this link in a browser to log in with Google:\n\n  ${VALID_AUTH_URL}\n\nThen paste the authorization code:`;
    expect(extractAntigravityAuthUrlFromOutput(cliText)).toBe(VALID_AUTH_URL);
    expect(extractAntigravityAuthUrlFromOutput('no link here')).toBeNull();
  });

  it('extracts and validates authorization code from callback URL or pasted code while rejecting malicious inputs', () => {
    expect(
      extractAntigravityAuthCode(
        'https://antigravity.google/oauth-callback?state=abc123&code=4%2F0AeanS0SampleAuthCode_12345&scope=email',
      ),
    ).toBe('4/0AeanS0SampleAuthCode_12345');
    expect(extractAntigravityAuthCode('  4/0AeanS0SampleAuthCode_12345  ')).toBe(
      '4/0AeanS0SampleAuthCode_12345',
    );
    expect(
      extractAntigravityAuthCode(
        'https://evil.example/oauth-callback?code=4/0AeanS0SampleAuthCode',
      ),
    ).toBeNull();
    expect(extractAntigravityAuthCode('4/0AeanS0Bad\ncode-injection')).toBeNull();
    expect(extractAntigravityAuthCode('short')).toBeNull();
    expect(extractAntigravityAuthCode('has spaces in code string')).toBeNull();
    expect(extractAntigravityAuthCode('javascript:alert(1)')).toBeNull();
  });
});
