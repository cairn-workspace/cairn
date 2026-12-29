import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isTransientNshDownloadError, packageWebScene } from './build-product-scene.mjs';

test('classifies interrupted nsh component downloads as transient without matching build errors', () => {
  assert.equal(
    isTransientNshDownloadError(
      'error download the component `web`: GET https://github.com/longbridge/nsh/releases/download/v0.10.0/nsh-web.tar.gz: io: Peer disconnected',
    ),
    true,
  );
  assert.equal(
    isTransientNshDownloadError('error downloading the component `web`: connection reset by peer'),
    true,
  );
  assert.equal(
    isTransientNshDownloadError(
      'error download the component `web`: HTTP status 503 Service Unavailable',
    ),
    true,
  );
  assert.equal(isTransientNshDownloadError('error TS2304: Cannot find name App'), false);
  assert.equal(
    isTransientNshDownloadError('error download the component `web`: HTTP status 404 Not Found'),
    false,
  );
});

test('retries transient nsh web component download disconnect and cleans partial output before succeeding', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-scene-retry-'));
  const made = join(root, '.package');
  const delays = [];
  const stderrChunks = [];
  let calls = 0;

  try {
    packageWebScene({
      cwd: root,
      outDir: made,
      maxAttempts: 3,
      baseDelayMs: 500,
      sleep: (ms) => delays.push(ms),
      stderrWrite: (chunk) => stderrChunks.push(chunk),
      stdoutWrite: () => {},
      spawn: () => {
        calls += 1;
        if (calls === 1) {
          mkdirSync(made, { recursive: true });
          writeFileSync(join(made, 'partial.tmp'), 'incomplete');
          return {
            status: 1,
            stdout: 'Built App.tsx\n',
            stderr:
              'error download the component `web`: GET https://github.com/longbridge/nsh/releases/download/v0.10.0/nsh-web.tar.gz: io: Peer disconnected\n',
          };
        }
        assert.equal(existsSync(made), false);
        mkdirSync(join(made, 'Cairn'), { recursive: true });
        return { status: 0, stdout: 'Packaged\n', stderr: '' };
      },
    });

    assert.equal(calls, 2);
    assert.deepEqual(delays, [500]);
    assert.equal(existsSync(join(made, 'Cairn')), true);
    assert.match(stderrChunks.join(''), /retrying in 500ms/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stops immediately on non-transient build errors and surfaces stderr', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-scene-fail-'));
  const delays = [];
  let calls = 0;

  try {
    assert.throws(
      () =>
        packageWebScene({
          cwd: root,
          outDir: join(root, '.package'),
          maxAttempts: 3,
          baseDelayMs: 500,
          sleep: (ms) => delays.push(ms),
          stderrWrite: () => {},
          stdoutWrite: () => {},
          spawn: () => {
            calls += 1;
            return {
              status: 1,
              stdout: '',
              stderr: 'SyntaxError: Unexpected token in App.tsx\n',
            };
          },
        }),
      /Unexpected token in App\.tsx/,
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('surfaces the final error after exhausting retries on repeated component disconnects', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-scene-exhaust-'));
  const delays = [];
  let calls = 0;

  try {
    assert.throws(
      () =>
        packageWebScene({
          cwd: root,
          outDir: join(root, '.package'),
          maxAttempts: 3,
          baseDelayMs: 250,
          sleep: (ms) => delays.push(ms),
          stderrWrite: () => {},
          stdoutWrite: () => {},
          spawn: () => {
            calls += 1;
            return {
              status: 1,
              stdout: '',
              stderr:
                'error download the component `web`: GET https://github.com/longbridge/nsh/releases/download/v0.10.0/nsh-web.tar.gz: io: Peer disconnected\n',
            };
          },
        }),
      /Peer disconnected/,
    );
    assert.equal(calls, 3);
    assert.deepEqual(delays, [250, 500]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
