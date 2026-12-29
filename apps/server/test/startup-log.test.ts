import { ENV_VARS } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  authStartupRefusal,
  insecureBindWarning,
  loadConfig,
  missingRequiredTokenError,
  tokenAuthStartupLines,
} from '../src/system/config.js';
import { startupMessage } from '../src/system/startup-log.js';

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

describe('startup log (#1998)', () => {
  test('the online line names the daemon start command and approval prompt', () => {
    const message = startupMessage();
    expect(message).toContain('http://<host>:<port>');
    expect(message).not.toContain('/app');
    expect(message).toContain('install-runner.sh');
    expect(message).toContain('start --server <server-url>');
    expect(message).toContain('8-character code');
    expect(message).not.toContain('api-keys');
  });

  test('the online line prints a directly openable server URL for loopback and wildcard binds', () => {
    const loopback = startupMessage({ host: '127.0.0.1', port: 19876 });
    expect(loopback).toContain('http://127.0.0.1:19876');
    expect(loopback).not.toContain('/app');
    expect(loopback).toContain('start --server http://127.0.0.1:19876');
    expect(loopback).toContain('install-runner.sh');

    const wildcard = startupMessage({ host: '0.0.0.0', port: 8787 });
    expect(wildcard).toContain('http://127.0.0.1:8787');
    expect(wildcard).not.toContain('/app');
    expect(wildcard).toContain('start --server <server-url>');
  });

  test('every startup log line is English-only', () => {
    const lines = [
      startupMessage(),
      ...tokenAuthStartupLines(loadConfig({ authToken: 'token', requireToken: true })),
      ...tokenAuthStartupLines(loadConfig({ authToken: 'token', host: '0.0.0.0' })),
      insecureBindWarning(loadConfig({ host: '0.0.0.0', authToken: null })),
      insecureBindWarning(loadConfig({ host: '127.0.0.1', authOff: true, authToken: null })),
      missingRequiredTokenError(loadConfig({ requireToken: true, authToken: null })),
      authStartupRefusal(loadConfig({ host: '0.0.0.0', authToken: null })),
      authStartupRefusal(loadConfig({ host: '0.0.0.0', authOff: true, authToken: null })),
    ];
    const written = lines.filter((line): line is string => line !== null);
    expect(written, 'a startup message builder returned null').toHaveLength(lines.length);
    for (const line of written) expect(line, line).not.toMatch(CJK);
  });

  test('a half-configured oauth client fails in English', () => {
    vi.stubEnv(ENV_VARS.githubOauthClientId, 'client-id');
    let thrown: unknown;
    try {
      loadConfig();
    } catch (error) {
      thrown = error;
    }
    vi.unstubAllEnvs();
    expect(String(thrown)).toContain(ENV_VARS.githubOauthClientId);
    expect(String(thrown)).toContain(ENV_VARS.githubOauthClientSecret);
    expect(String(thrown)).not.toMatch(CJK);
  });
});
