import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePackagedJourneyArgs } from './packaged-journey.mjs';

test('copyServerLogs keeps the packaged server log with the failure evidence', async () => {
  const { copyServerLogs } = await import('./packaged-journey.mjs');
  const { makeTestTempDir, releaseTestTempDir } = await import('../testing/test-tmpdir.mjs');
  const { mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const scratch = makeTestTempDir('packaged-journey-logs-');
  try {
    const userData = join(scratch, 'profile');
    const evidence = join(scratch, 'evidence');
    mkdirSync(join(userData, 'logs'), { recursive: true });
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(userData, 'logs', 'server.log'), 'unhandled error: boom\n');
    writeFileSync(join(userData, 'logs', 'server.log.1'), 'older\n');
    writeFileSync(join(userData, 'logs', 'notes.txt'), 'not a log\n');
    assert.deepEqual(copyServerLogs(userData, evidence).sort(), ['server.log', 'server.log.1']);
    assert.equal(
      readFileSync(join(evidence, 'server.log'), 'utf8'),
      'unhandled error: boom\n',
      'the 500 that failed the journey must survive in the evidence',
    );
    assert.equal(existsSync(join(evidence, 'notes.txt')), false);
    assert.deepEqual(copyServerLogs(join(scratch, 'missing'), evidence), []);
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('parsePackagedJourneyArgs defaults to both server modes when --mode is omitted', () => {
  assert.deepEqual(parsePackagedJourneyArgs(['release/mac-arm64/Cairn.app'], '/work'), {
    appPath: 'release/mac-arm64/Cairn.app',
    evidenceRoot: '/work/release/packaged-journeys',
    modes: ['local-server', 'remote-server'],
  });
});

test('parsePackagedJourneyArgs accepts --mode as separate or equals flag', () => {
  assert.deepEqual(
    parsePackagedJourneyArgs(['/work/Cairn.app', '/work/out', '--mode', 'remote-server']),
    {
      appPath: '/work/Cairn.app',
      evidenceRoot: '/work/out',
      modes: ['remote-server'],
    },
  );
  assert.deepEqual(
    parsePackagedJourneyArgs(['--mode=local-server', '/work/Cairn.app', '/work/out']),
    {
      appPath: '/work/Cairn.app',
      evidenceRoot: '/work/out',
      modes: ['local-server'],
    },
  );
});

test('parsePackagedJourneyArgs rejects missing appPath or unknown mode', () => {
  assert.throws(() => parsePackagedJourneyArgs([]), /usage:/);
  assert.throws(() => parsePackagedJourneyArgs(['/work/Cairn.app', '--mode', 'bogus']), /unknown/);
  assert.throws(() => parsePackagedJourneyArgs(['/work/Cairn.app', '--unknown']), /unknown option/);
});

test('packagedAppVersion reads the version the packaged app announces, so the remote host matches it', async () => {
  const { packagedAppVersion } = await import('./packaged-journey.mjs');
  const { makeTestTempDir, releaseTestTempDir } = await import('../testing/test-tmpdir.mjs');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const scratch = makeTestTempDir('packaged-journey-version-');
  try {
    mkdirSync(join(scratch, 'Contents'), { recursive: true });
    writeFileSync(
      join(scratch, 'Contents', 'Info.plist'),
      '<dict><key>CFBundleVersion</key>\n<string>9</string>\n<key>CFBundleShortVersionString</key>\n\t<string>0.1.1172</string></dict>',
    );
    assert.equal(packagedAppVersion(scratch), '0.1.1172');
  } finally {
    releaseTestTempDir(scratch);
  }
});
