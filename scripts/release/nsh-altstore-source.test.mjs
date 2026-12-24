import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAltStoreSource, nshAltStoreSourceUrl } from './nsh-altstore-source.mjs';

const VALID_SHA = 'a'.repeat(64);
const BASE_INPUT = {
  version: '0.1.9300',
  build: 9300,
  repo: 'cairn-workspace/cairn',
  channel: 'preview',
  bundleIdentifier: 'dev.cairn.nsh',
  ipaUrl:
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/Cairn-0.1.9300.ipa',
  ipaSize: 18_432_000,
  ipaSha256: VALID_SHA,
  date: '2026-12-24T09:00:00Z',
  notes: 'Initial iOS sideload release',
};

test('builds a valid SideStore/AltStore source manifest with version metadata', () => {
  const source = buildAltStoreSource(BASE_INPUT);
  assert.equal(source.identifier, 'dev.cairn.nsh.preview');
  assert.equal(
    source.sourceURL,
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/altstore-source.json',
  );
  assert.equal(source.apps.length, 1);
  const app = source.apps[0];
  assert.equal(app.bundleIdentifier, 'dev.cairn.nsh');
  assert.equal(app.versions.length, 1);
  assert.deepEqual(app.versions[0], {
    version: '0.1.9300',
    buildVersion: '9300',
    date: '2026-12-24T09:00:00Z',
    localizedDescription: 'Initial iOS sideload release',
    downloadURL: BASE_INPUT.ipaUrl,
    size: 18_432_000,
    sha256: VALID_SHA,
    minOSVersion: '16.0',
  });
});

test('prepends newer release and deduplicates matching version/build from existing source', () => {
  const first = buildAltStoreSource(BASE_INPUT);
  const second = buildAltStoreSource(
    {
      ...BASE_INPUT,
      version: '0.1.9301',
      build: 9301,
      ipaUrl:
        'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/Cairn-0.1.9301.ipa',
      date: '2026-12-25T09:00:00Z',
      notes: 'Bug fixes',
    },
    first,
  );
  assert.deepEqual(
    second.apps[0].versions.map((entry) => `${entry.version}+${entry.buildVersion}`),
    ['0.1.9301+9301', '0.1.9300+9300'],
  );

  const replaced = buildAltStoreSource({ ...BASE_INPUT, notes: 'Re-signed IPA' }, second);
  assert.equal(replaced.apps[0].versions.length, 2);
  assert.equal(replaced.apps[0].versions[0].localizedDescription, 'Re-signed IPA');
});

test('rejects invalid semver, non-HTTPS IPA URL, invalid size, or malformed sha256', () => {
  assert.throws(() => nshAltStoreSourceUrl({ repo: 'bad', channel: 'preview' }));
  assert.throws(() => nshAltStoreSourceUrl({ repo: 'o/r', channel: '../x' }));
  assert.throws(() => buildAltStoreSource({ ...BASE_INPUT, version: '0.1' }));
  assert.throws(() => buildAltStoreSource({ ...BASE_INPUT, ipaUrl: 'http://example.com/a.ipa' }));
  assert.throws(() => buildAltStoreSource({ ...BASE_INPUT, ipaSize: 0 }));
  assert.throws(() => buildAltStoreSource({ ...BASE_INPUT, ipaSha256: 'not-hex' }));
});

test('uses fileURLToPath for Windows-safe CLI detection', () => {
  const source = readFileSync(
    fileURLToPath(new URL('./nsh-altstore-source.mjs', import.meta.url)),
    'utf8',
  );
  assert.match(source, /fileURLToPath\(import\.meta\.url\)/);
});
