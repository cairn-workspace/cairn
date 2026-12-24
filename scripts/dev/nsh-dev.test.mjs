import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { devConfig, serverEnv } from './nsh-dev.mjs';

const APPS = join(dirname(fileURLToPath(import.meta.url)), '../../apps');
const released = JSON.parse(readFileSync(join(APPS, 'nsh/nsh.json'), 'utf8'));

test('the development app cannot be taken for the released one', () => {
  const dev = devConfig(released);
  assert.notEqual(dev.id, released.id);
  assert.notEqual(dev.name, released.name);
  assert.equal(dev.updater, undefined);
  assert.equal(dev.schemes, undefined);
  assert.deepEqual(dev.capabilities, released.capabilities);
});

test('every path of the development app exists beside it', () => {
  const dev = devConfig(released);
  const paths = [dev.entry, dev.rust, dev.theme, ...Object.values(dev.icon)];
  for (const path of paths) assert.ok(existsSync(join(APPS, path)), path);
  assert.deepEqual(
    Object.values(dev.resolve.alias).map((path) => join(APPS, path)),
    Object.values(released.resolve.alias).map((path) => join(APPS, 'nsh', path)),
  );
});

test('the development server never inherits the settings of another Cairn', () => {
  const env = serverEnv({ PATH: '/bin', CAIRN_HOME: '/real', CAIRN_TOKEN: 'real' }, '/dev-home');
  assert.equal(env.CAIRN_HOME, '/dev-home');
  assert.equal(env.CAIRN_TOKEN, undefined);
  assert.equal(env.PATH, '/bin');
});
