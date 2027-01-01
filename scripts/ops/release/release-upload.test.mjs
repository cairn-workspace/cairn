import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  isTransientReleaseUploadError,
  parseReleaseUploadArgs,
  uploadReleaseAssetsWithRetry,
  upsertReleaseWithRetry,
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

test('upsertReleaseWithRetry retries transient HTTP 500 on gh release edit and omits --target', async () => {
  const calls = [];
  const sleeps = [];
  let editAttempts = 0;

  const result = await upsertReleaseWithRetry({
    repo: 'cairn-workspace/cairn',
    tag: 'nsh-canary',
    target: '624fad770a4c32e3679afca55b3719e7deec6127',
    prerelease: true,
    title: 'Cairn Native canary (0.1.10759)',
    notesFile: '/tmp/notes.md',
    maxAttempts: 4,
    baseDelayMs: 250,
    runGh: (args) => {
      calls.push(args);
      if (args[1] === 'view') return;
      if (args[1] === 'edit') {
        editAttempts += 1;
        if (editAttempts < 3) {
          const err = new Error('gh failed');
          err.stderr =
            'HTTP 500 (https://api.github.com/repos/cairn-workspace/cairn/releases/494573569)';
          throw err;
        }
      }
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.deepEqual(result, { action: 'edit', attempts: 3 });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0], ['release', 'view', 'nsh-canary', '--repo', 'cairn-workspace/cairn']);
  assert.deepEqual(calls[1], [
    'release',
    'edit',
    'nsh-canary',
    '--repo',
    'cairn-workspace/cairn',
    '--prerelease',
    '--title',
    'Cairn Native canary (0.1.10759)',
    '--notes-file',
    '/tmp/notes.md',
  ]);
  assert.equal(calls[1].includes('--target'), false);
  assert.deepEqual(sleeps, [250, 500]);
});

test('upsertReleaseWithRetry retries transient HTTP 500 on gh release view before editing', async () => {
  const calls = [];
  const sleeps = [];
  let viewAttempts = 0;

  const result = await upsertReleaseWithRetry({
    repo: 'cairn-workspace/cairn',
    tag: 'nsh-canary',
    target: 'abc123',
    prerelease: true,
    title: 'Title',
    notesFile: '/tmp/notes.md',
    maxAttempts: 3,
    baseDelayMs: 100,
    runGh: (args) => {
      calls.push(args);
      if (args[1] === 'view') {
        viewAttempts += 1;
        if (viewAttempts === 1) {
          const err = new Error('gh failed');
          err.stderr =
            'HTTP 500 (https://api.github.com/repos/cairn-workspace/cairn/releases/tags/nsh-canary)';
          throw err;
        }
      }
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.deepEqual(result, { action: 'edit', attempts: 1 });
  assert.equal(viewAttempts, 2);
  assert.equal(
    calls.some((args) => args[1] === 'create'),
    false,
  );
  assert.deepEqual(sleeps, [100]);
});

test('upsertReleaseWithRetry creates release with --target when view returns not found', async () => {
  const calls = [];
  const sleeps = [];
  let createAttempts = 0;

  const result = await upsertReleaseWithRetry({
    repo: 'cairn-workspace/cairn',
    tag: 'nsh-canary',
    target: 'deadbeef',
    prerelease: true,
    title: 'Title',
    notesFile: '/tmp/notes.md',
    maxAttempts: 3,
    baseDelayMs: 100,
    runGh: (args) => {
      calls.push(args);
      if (args[1] === 'view') {
        const err = new Error('release not found');
        err.stderr = 'release not found';
        throw err;
      }
      if (args[1] === 'create') {
        createAttempts += 1;
        if (createAttempts === 1) {
          const err = new Error('HTTP 502 Bad Gateway');
          err.stderr = 'HTTP 502 Bad Gateway';
          throw err;
        }
      }
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.deepEqual(result, { action: 'create', attempts: 2 });
  assert.deepEqual(calls[1], [
    'release',
    'create',
    'nsh-canary',
    '--repo',
    'cairn-workspace/cairn',
    '--target',
    'deadbeef',
    '--prerelease',
    '--title',
    'Title',
    '--notes-file',
    '/tmp/notes.md',
  ]);
  assert.deepEqual(sleeps, [100]);
});

test('upsertReleaseWithRetry fails immediately on 403 during view without attempting create', async () => {
  const calls = [];
  await assert.rejects(
    () =>
      upsertReleaseWithRetry({
        repo: 'cairn-workspace/cairn',
        tag: 'nsh-canary',
        title: 'Title',
        notesFile: '/tmp/notes.md',
        runGh: (args) => {
          calls.push(args);
          const err = new Error('HTTP 403 Forbidden');
          err.stderr = 'HTTP 403 Forbidden';
          throw err;
        },
        sleep: async () => {},
      }),
    /HTTP 403 Forbidden/,
  );
  assert.equal(calls.length, 1);
});

test('nsh-canary.yml and nsh-build.yml delegate release upsert and upload through release-upload.mjs', () => {
  for (const rel of ['.github/workflows/nsh-canary.yml', '.github/workflows/nsh-build.yml']) {
    const workflow = readFileSync(join(ROOT, rel), 'utf8');
    assert.equal(
      workflow.includes('gh release edit '),
      false,
      `${rel} must not call raw unretried gh release edit`,
    );
    assert.equal(
      workflow.includes('gh release create '),
      false,
      `${rel} must not call raw unretried gh release create`,
    );
    assert.equal(
      workflow.includes('gh release upload '),
      false,
      `${rel} must not call raw unretried gh release upload`,
    );
    assert.match(
      workflow,
      /node scripts\/ops\/release\/release-upload\.mjs\s+\\\n\s+--upsert\b/,
      rel,
    );
    assert.match(workflow, /node scripts\/ops\/release\/release-upload\.mjs\s+\\\n\s+--repo /, rel);
  }
});
