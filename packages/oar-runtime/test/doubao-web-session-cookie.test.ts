import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOUBAO_SESSION_COOKIE_NAMES,
  DOUBAO_WEB_LOGIN_URL,
  hasDoubaoSessionCookieHeader,
  readDoubaoWebSession,
  sanitizeDoubaoCookieHeader,
  writeDoubaoWebSession,
} from '../src/usage/doubao-usage.js';

const tempDirs: string[] = [];

function makeSessionPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-cookie-'));
  tempDirs.push(dir);
  return join(dir, 'web-session.json');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Doubao WKWebView session cookie validation and storage', () => {
  it('accepts each recognized Doubao session cookie and deduplicates pairs', () => {
    expect(DOUBAO_WEB_LOGIN_URL).toBe('https://www.doubao.com/');
    for (const key of DOUBAO_SESSION_COOKIE_NAMES) {
      expect(hasDoubaoSessionCookieHeader(`${key}=val-1`)).toBe(true);
    }
    expect(
      sanitizeDoubaoCookieHeader('ttwid=old; sessionid=first; sessionid=second; malformed; a='),
    ).toBe('ttwid=old; sessionid=second');
  });

  it('rejects empty, anonymous-only, and header-injection payloads', () => {
    expect(sanitizeDoubaoCookieHeader('')).toBeNull();
    expect(sanitizeDoubaoCookieHeader('   ')).toBeNull();
    expect(sanitizeDoubaoCookieHeader('ttwid=anon; csrftoken=123')).toBeNull();
    expect(sanitizeDoubaoCookieHeader('sessionid=ok\nInjected: yes')).toBeNull();
    expect(sanitizeDoubaoCookieHeader('sessionid=ok\r\nInjected: yes')).toBeNull();
  });

  it('persists sanitized cookie atomically and reads it back', () => {
    const path = makeSessionPath();
    const cookie = sanitizeDoubaoCookieHeader('sessionid=wk-123; sid_tt=tt-456');
    expect(cookie).toBe('sessionid=wk-123; sid_tt=tt-456');
    if (cookie === null) throw new Error('expected valid cookie');
    writeDoubaoWebSession({ cookie, updatedAt: '2026-12-31T00:00:00.000Z' }, path);
    expect(readDoubaoWebSession(path)).toEqual({
      cookie: 'sessionid=wk-123; sid_tt=tt-456',
      updatedAt: '2026-12-31T00:00:00.000Z',
    });
  });
});
