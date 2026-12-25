import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildUnsignedIpa, resolveIosArtifactName, stampIosVersion } from './nsh-ios-package.mjs';

test('resolveIosArtifactName produces SideStore-compatible unsigned and signed IPA filenames', () => {
  assert.equal(resolveIosArtifactName('0.1.9200'), 'Cairn-0.1.9200-ios-unsigned.ipa');
  assert.equal(resolveIosArtifactName('0.1.9200', true), 'Cairn-0.1.9200-ios-signed.ipa');
  assert.throws(() => resolveIosArtifactName('../bad'), /invalid version/i);
});

test('stampIosVersion updates nsh.json version and ios build number deterministically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ios-stamp-'));
  try {
    const manifestPath = join(dir, 'nsh.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({ name: 'Cairn', version: '0.1.0', ios: {} }, null, 2),
    );
    const stamped = stampIosVersion({
      nshJsonPath: manifestPath,
      version: '0.1.9200',
      buildNumber: 9200,
    });
    assert.equal(stamped.version, '0.1.9200');
    assert.equal(stamped.ios.buildNumber, '9200');
    const onDisk = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(onDisk.version, '0.1.9200');
    assert.equal(onDisk.ios.buildNumber, '9200');

    assert.throws(
      () => stampIosVersion({ nshJsonPath: manifestPath, version: '0.1.9200', buildNumber: 0 }),
      /buildNumber/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildUnsignedIpa packages Payload/Cairn.app into an unsigned IPA and rejects bundles without Info.plist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ios-ipa-'));
  try {
    const badApp = join(dir, 'Empty.app');
    mkdirSync(badApp, { recursive: true });
    assert.throws(
      () => buildUnsignedIpa({ appBundleDir: badApp, outputDir: dir, version: '0.1.9200' }),
      /Info\.plist/i,
    );

    const appDir = join(dir, 'Cairn.app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'Info.plist'), '<plist><dict></dict></plist>');
    writeFileSync(join(appDir, 'Cairn'), 'binary-stub');

    const res = buildUnsignedIpa({ appBundleDir: appDir, outputDir: dir, version: '0.1.9200' });
    assert.equal(res.fileName, 'Cairn-0.1.9200-ios-unsigned.ipa');
    assert.equal(existsSync(res.ipaPath), true);

    const listing = execFileSync('python3', ['-m', 'zipfile', '-l', res.ipaPath], {
      encoding: 'utf8',
    });
    assert.match(listing, /Payload\/Cairn\.app\/Info\.plist/);
    assert.match(listing, /Payload\/Cairn\.app\/Cairn/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nsh-ios.yml workflow exists with simulator test and unsigned IPA packaging jobs', () => {
  const wf = readFileSync(join(process.cwd(), '.github/workflows/nsh-ios.yml'), 'utf8');
  assert.match(wf, /^name: nsh-ios/m);
  assert.match(wf, /ios-simulator-test:/);
  assert.match(wf, /package-unsigned-ipa:/);
  assert.match(wf, /nsh-ios-package\.mjs/);
  assert.match(wf, /--target ios-simulator/);
  assert.match(wf, /Phone\.test\.tsx/);
});
