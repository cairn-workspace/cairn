import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cleanEnv } from './s212-onboarding-soak.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

test('soak server and runner never reach the real update feed', () => {
  const env = cleanEnv('/tmp/soak-home', '/tmp/soak-cairn');
  assert.ok(env.CAIRN_UPDATE_FEED_URL, 'CAIRN_UPDATE_FEED_URL must be pinned');
  assert.equal(new URL(env.CAIRN_UPDATE_FEED_URL).hostname, '127.0.0.1');
});

test('clean server and runner report the same release version, so no runner self-update is offered', () => {
  const env = cleanEnv('/tmp/soak-home', '/tmp/soak-cairn');
  assert.ok(env.CAIRN_SERVER_VERSION, 'CAIRN_SERVER_VERSION must be pinned');
  assert.ok(env.CAIRN_RUNNER_RELEASE_VERSION, 'CAIRN_RUNNER_RELEASE_VERSION must be pinned');
  assert.equal(
    env.CAIRN_RUNNER_RELEASE_VERSION,
    env.CAIRN_SERVER_VERSION,
    'runnerReleaseVersion equal to the server version short-circuits presenceUpdateFor',
  );
  assert.match(env.CAIRN_SERVER_VERSION, /^\d+\.\d+\.\d+$/);
});

test('the gate observes presence on the enrolled machine row, not two unrelated global text probes', () => {
  const src = readFileSync(join(HERE, 's212-onboarding-soak.mjs'), 'utf8');
  assert.match(src, /api\/teams\/\$\{teamId\}\/machines/, 'must poll the server presence API');
  assert.match(src, /target\?\.online === true/, 'must wait for the enrolled machine to be online');
  assert.match(src, /getByTestId\('machine-item'\)/, 'must scope to a machine row');
  assert.match(src, /getByTestId\('machine-item-status'\)/, 'must scope to that row status');
  assert.doesNotMatch(
    src,
    /getByText\('在线'\)\s*\.first\(\)/,
    'a global first 在线 probe can match an unrelated element',
  );
});
