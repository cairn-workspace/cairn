import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanEnv } from './s212-onboarding-soak.mjs';

test('soak server and runner never reach the real update feed', () => {
  const env = cleanEnv('/tmp/soak-home', '/tmp/soak-cairn');
  assert.ok(env.CAIRN_UPDATE_FEED_URL, 'CAIRN_UPDATE_FEED_URL must be pinned');
  assert.equal(new URL(env.CAIRN_UPDATE_FEED_URL).hostname, '127.0.0.1');
});
