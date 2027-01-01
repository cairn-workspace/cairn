import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  isTransientReleaseUploadError,
  parseReleaseUploadArgs,
  uploadReleaseAssetsWithRetry,
} from './release-upload.mjs';

const ROOT = join(import.meta.dirname, '../../..');

test('classifies transient GitHub release upload errors vs permanent errors', () => {
  assert.equal(
    isTransientReleaseUploadError(
      'HTTP 500 (https://api.github.com/repos/cairn-workspace/cairn/releases/assets/977856757)',
    ),
    true,
  );
  assert.equal(isTransientReleaseUploadError('HTTP 502: Bad Gateway'), true);
  assert.equal(isTransientReleaseUploadError('HTTP 503 Service Unavailable'), true);
  assert.equal(isTransientReleaseUploadError('HTTP 504 Gateway Timeout'), true);
  assert.equal(isTransientReleaseUploadError('HTTP 429 Too Many Requests'), true);
  assert.equal(isTransientReleaseUploadError('read ECONNRESET'), true);
  assert.equal(isTransientReleaseUploadError('connect ETIMEDOUT'), true);
  assert.equal(isTransientReleaseUploadError('unexpected EOF'), true);

  assert.equal(isTransientReleaseUploadError('HTTP 401 Unauthorized'), false);
  assert.equal(isTransientReleaseUploadError('HTTP 403 Forbidden'), false);
  assert.equal(isTransientReleaseUploadError('HTTP 404 Not Found'), false);
  assert.equal(isTransientReleaseUploadError('HTTP 422 Unprocessable Entity'), false);
  assert.equal(
    isTransientReleaseUploadError('open missing.tar.gz: no such file or directory'),
    false,
  );
});

test('retries transient HTTP 500 with exponential backoff and succeeds', async () => {
  const calls = [];
  const sleeps = [];
  let attempt = 0;

  const result = await uploadReleaseAssetsWithRetry({
    tag: 'runner-artifacts',
    files: ['a.tar.gz', 'b.zip'],
    cwd: '/tmp/release',
    maxAttempts: 4,
    baseDelayMs: 500,
    runGh: (args, cwd) => {
      attempt += 1;
      calls.push({ args, cwd });
      if (attempt < 3) {
        const err = new Error('gh failed');
        err.stderr =
          'HTTP 500 (https://api.github.com/repos/cairn-workspace/cairn/releases/assets/977856757)';
        throw err;
      }
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.deepEqual(result, { attempts: 3 });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], {
    args: ['release', 'upload', 'runner-artifacts', 'a.tar.gz', 'b.zip', '--clobber'],
    cwd: '/tmp/release',
  });
  assert.deepEqual(sleeps, [500, 1000]);
});

test('fails immediately without retrying on non-transient errors', async () => {
  const sleeps = [];
  let calls = 0;

  await assert.rejects(
    () =>
      uploadReleaseAssetsWithRetry({
        tag: 'runner-artifacts',
        files: ['a.tar.gz'],
        maxAttempts: 4,
        baseDelayMs: 100,
        runGh: () => {
          calls += 1;
          const err = new Error('HTTP 404 Not Found');
          err.stderr = 'HTTP 404 Not Found';
          throw err;
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    /HTTP 404 Not Found/,
  );

  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('exhausts maxAttempts on persistent HTTP 500 and rethrows', async () => {
  const sleeps = [];
  let calls = 0;

  await assert.rejects(
    () =>
      uploadReleaseAssetsWithRetry({
        tag: 'runner-artifacts',
        files: ['runner-latest.json'],
        maxAttempts: 3,
        baseDelayMs: 250,
        runGh: () => {
          calls += 1;
          const err = new Error('HTTP 500');
          err.stderr = 'HTTP 500';
          throw err;
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    /HTTP 500/,
  );

  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [250, 500]);
});

test('parses CLI arguments including --cwd and --max-attempts', () => {
  assert.deepEqual(
    parseReleaseUploadArgs([
      '--cwd',
      'apps/daemon/release',
      '--max-attempts',
      '5',
      '--base-delay-ms',
      '1000',
      'runner-artifacts',
      'a.tar.gz',
      'b.zip',
    ]),
    {
      cwd: 'apps/daemon/release',
      maxAttempts: 5,
      baseDelayMs: 1000,
      tag: 'runner-artifacts',
      files: ['a.tar.gz', 'b.zip'],
    },
  );
});

test('runner-release.yml delegates all runner-artifacts uploads through release-upload.mjs', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/runner-release.yml'), 'utf8');
  assert.equal(
    workflow.includes('gh release upload runner-artifacts'),
    false,
    'runner-release.yml must not call raw unretried gh release upload runner-artifacts',
  );
  const matches = workflow.match(/node scripts\/ops\/release\/release-upload\.mjs/g) ?? [];
  assert.ok(
    matches.length >= 2,
    `expected runner-release.yml to use release-upload.mjs for bundles and manifest, found ${matches.length}`,
  );
});
