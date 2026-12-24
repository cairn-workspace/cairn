import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  collectSanitizedDiagnostics,
  DEFAULT_FEEDBACK_ENDPOINT,
  sanitizeFeedbackText,
  submitFeedbackReport,
} from '../src/services/system/feedback.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'cairn-feedback-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('sanitizeFeedbackText', () => {
  test('redacts tokens, cookies, home paths, and extra secrets of at least 6 characters', () => {
    const raw = [
      'token=cairn_dev_abc12345',
      'cookie: cairn_session=secret_sess_val; other=1',
      'https://x.test/cb?pair=pairval#token=fragtok',
      '/Users/alice/work /home/bob/code C:\\Users\\carol\\docs',
      'exact6 short',
    ].join('\n');

    const sanitized = sanitizeFeedbackText(raw, ['exact6', 'short']);
    expect(sanitized).not.toContain('cairn_dev_abc12345');
    expect(sanitized).not.toContain('secret_sess_val');
    expect(sanitized).not.toContain('pairval');
    expect(sanitized).not.toContain('fragtok');
    expect(sanitized).toContain('/Users/~');
    expect(sanitized).toContain('/home/~');
    expect(sanitized).toContain('C:\\Users\\~');
    expect(sanitized).not.toContain('exact6');
    expect(sanitized).toContain('short');
  });
});

describe('collectSanitizedDiagnostics', () => {
  test('filters symlinks, directories, empty and whitespace-only logs, and enforces maxChars', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'data');
    mkdirSync(join(homeDir, 'logs'), { recursive: true });
    mkdirSync(join(dataDir, 'logs'), { recursive: true });

    writeFileSync(join(homeDir, 'logs', 'target.txt'), 'secret target');
    symlinkSync(join(homeDir, 'logs', 'target.txt'), join(homeDir, 'logs', 'link.log'));
    mkdirSync(join(homeDir, 'logs', 'dir.log'));
    writeFileSync(join(homeDir, 'logs', 'empty.log'), '');
    writeFileSync(join(homeDir, 'logs', 'blank.log'), '   \n\t  ');
    writeFileSync(join(homeDir, 'logs', 'ignore.txt'), 'not a log');
    writeFileSync(
      join(dataDir, 'logs', 'app.log'),
      `${'x'.repeat(100)}TAIL_SECRET_VAL${'y'.repeat(450)}`,
    );

    const out = collectSanitizedDiagnostics({
      homeDir,
      dataDir,
      maxChars: 500,
      extraSecrets: ['TAIL_SECRET_VAL'],
    });

    expect(out).toContain('--- app.log ---');
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain('TAIL_SECRET_VAL');
    expect(out).not.toContain('link.log');
    expect(out).not.toContain('dir.log');
    expect(out).not.toContain('empty.log');
    expect(out).not.toContain('blank.log');
    expect(out).not.toContain('ignore.txt');
    expect(out.length).toBeLessThanOrEqual(500);
  });
});

describe('submitFeedbackReport', () => {
  test('persists local feedback in nested dataDir, respects includeLogs and extraSecrets', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'nested', 'data');
    mkdirSync(join(homeDir, 'logs'), { recursive: true });
    writeFileSync(join(homeDir, 'logs', 'server.log'), 'line with secret-key-123');

    const resWithLogs = await submitFeedbackReport({
      body: {
        message: 'Something broke with secret-key-123',
        route: '/home?token=abc',
        errorSummary: 'err secret-key-123',
        includeLogs: true,
      },
      homeDir,
      dataDir,
      endpoint: null,
      extraSecrets: ['secret-key-123'],
    });
    expect(resWithLogs).toEqual({ ok: true, id: expect.stringMatching(/^fb_[0-9a-f]{12}$/) });

    const resNoLogs = await submitFeedbackReport({
      body: {
        message: 'No logs please',
        includeLogs: false,
      },
      homeDir,
      dataDir,
      endpoint: '',
    });
    expect(resNoLogs).toEqual({ ok: true, id: expect.stringMatching(/^fb_[0-9a-f]{12}$/) });

    const lines = readFileSync(join(dataDir, 'feedback.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines).toHaveLength(2);
    expect(lines[0]?.message).toBe('Something broke with [REDACTED]');
    expect(lines[0]?.route).toBe('/home?[REDACTED]');
    expect(lines[0]?.errorSummary).toBe('err [REDACTED]');
    expect(String(lines[0]?.logs)).toContain('--- server.log ---');
    expect(String(lines[0]?.logs)).not.toContain('secret-key-123');

    expect(lines[1]?.route).toBeNull();
    expect(lines[1]?.errorSummary).toBeNull();
    expect('logs' in (lines[1] ?? {})).toBe(false);
  });

  test('uses default endpoint when omitted, validates remote response & https issueUrl, and falls back on error', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'data');
    const prevEnv = process.env.CAIRN_FEEDBACK_ENDPOINT;
    delete process.env.CAIRN_FEEDBACK_ENDPOINT;

    try {
      const seenUrls: string[] = [];
      const resValid = await submitFeedbackReport({
        body: { message: 'Remote success', includeLogs: false },
        homeDir,
        dataDir,
        fetchImpl: (async (url) => {
          seenUrls.push(String(url));
          return new Response(
            JSON.stringify({ id: 'gh-42', issueUrl: 'https://github.com/org/repo/issues/42' }),
            { status: 200 },
          );
        }) as typeof fetch,
      });
      expect(seenUrls).toEqual([DEFAULT_FEEDBACK_ENDPOINT]);
      expect(resValid).toEqual({
        ok: true,
        id: 'gh-42',
        issueUrl: 'https://github.com/org/repo/issues/42',
      });

      const resHttpUrl = await submitFeedbackReport({
        body: { message: 'Insecure issueUrl', includeLogs: false },
        homeDir,
        dataDir,
        endpoint: 'https://fb.example/submit',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ id: 'gh-43', issueUrl: 'http://github.com/org/repo/issues/43' }),
            { status: 200 },
          )) as typeof fetch,
      });
      expect(resHttpUrl).toEqual({ ok: true, id: 'gh-43' });

      const resMalformedUrl = await submitFeedbackReport({
        body: { message: 'Malformed issueUrl', includeLogs: false },
        homeDir,
        dataDir,
        endpoint: 'https://fb.example/submit',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ id: 'gh-44', issueUrl: 'not a valid url' }), {
            status: 200,
          })) as typeof fetch,
      });
      expect(resMalformedUrl).toEqual({ ok: true, id: 'gh-44' });

      const resBadRemoteId = await submitFeedbackReport({
        body: { message: 'Empty remote id', includeLogs: false },
        homeDir,
        dataDir,
        endpoint: 'https://fb.example/submit',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ id: '' }), { status: 200 })) as typeof fetch,
      });
      expect(resBadRemoteId).toEqual({ ok: true, id: expect.stringMatching(/^fb_[0-9a-f]{12}$/) });

      const resNetworkFail = await submitFeedbackReport({
        body: { message: 'Network error', includeLogs: false },
        homeDir,
        dataDir,
        endpoint: 'https://fb.example/submit',
        fetchImpl: (async () => {
          throw new Error('offline');
        }) as typeof fetch,
      });
      expect(resNetworkFail).toEqual({ ok: true, id: expect.stringMatching(/^fb_[0-9a-f]{12}$/) });
    } finally {
      if (prevEnv !== undefined) process.env.CAIRN_FEEDBACK_ENDPOINT = prevEnv;
    }
  });
});
