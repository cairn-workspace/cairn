import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildGateFailureFingerprint,
  runDesktopPreviewOnboardingGate,
  verifyPreviewArtifacts,
} from './desktop-preview-onboarding-gate.mjs';

const ROOT = resolve(import.meta.dirname, '../../..');

function createFakeIssueClient() {
  let nextNumber = 4201;
  const openIssues = [];
  const closedIssues = [];
  const calls = [];
  return {
    openIssues,
    closedIssues,
    calls,
    ensureLabel(name) {
      calls.push({ op: 'ensureLabel', name });
    },
    listOpenIssues(label) {
      calls.push({ op: 'listOpenIssues', label });
      return openIssues.map((it) => ({ ...it }));
    },
    listClosedIssues() {
      return closedIssues.map((it) => ({ ...it }));
    },
    createIssue({ title, body, labels }) {
      const number = nextNumber++;
      const url = `https://github.com/xiechimon/cairn/issues/${number}`;
      const record = { number, title, body, labels, url, updatedAt: new Date().toISOString() };
      openIssues.push(record);
      calls.push({ op: 'createIssue', number, title, labels });
      return { number, url };
    },
    updateIssue(number, { body }) {
      const target = openIssues.find((it) => it.number === number);
      if (target) target.body = body;
      calls.push({ op: 'updateIssue', number });
    },
  };
}

test('planted onboarding breakage blocks gate and files exactly one deduplicated auto:failure issue across repeated runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's222-gate-test-'));
  const client = createFakeIssueClient();
  const brokenSoak = async ({ outDir }) => {
    const err = new Error('PLANTED_BREAKAGE: FirstRunSetup deadlock on provider connect');
    writeFileSync(
      join(outDir, 'report.json'),
      JSON.stringify({ ok: false, failedStage: 'first_run_provider', error: err.message }),
    );
    throw err;
  };

  try {
    const run1 = await runDesktopPreviewOnboardingGate({
      outDir: join(dir, 'run-1'),
      sha: 'abc1234',
      channel: 'preview',
      skipPack: true,
      runSoak: brokenSoak,
      client,
    });
    assert.equal(run1.ok, false);
    assert.equal(run1.failedStage, 'first_run_provider');
    assert.match(run1.error, /PLANTED_BREAKAGE/);
    assert.equal(run1.issue?.action, 'created');
    assert.equal(run1.issue?.count, 1);
    assert.equal(client.openIssues.length, 1);
    assert.deepEqual(client.openIssues[0].labels, ['auto:failure']);

    const run2 = await runDesktopPreviewOnboardingGate({
      outDir: join(dir, 'run-2'),
      sha: 'def5678',
      channel: 'preview',
      skipPack: true,
      runSoak: brokenSoak,
      client,
    });
    assert.equal(run2.ok, false);
    assert.equal(run2.issue?.action, 'updated');
    assert.equal(run2.issue?.count, 2);
    assert.equal(client.openIssues.length, 1);
    assert.equal(client.calls.filter((c) => c.op === 'createIssue').length, 1);
    assert.equal(client.calls.filter((c) => c.op === 'updateIssue').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clean onboarding soak passes gate without filing any auto:failure issue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's222-gate-pass-'));
  const client = createFakeIssueClient();
  try {
    const dmgDir = join(dir, 'assets');
    mkdirSync(dmgDir, { recursive: true });
    writeFileSync(join(dmgDir, 'Cairn_0.1.0_aarch64.dmg'), 'dmg-bytes');
    writeFileSync(join(dmgDir, 'Cairn_0.1.0_aarch64.app.tar.gz'), 'tar-bytes');
    writeFileSync(join(dmgDir, 'Cairn_0.1.0_aarch64.app.tar.gz.sig'), 'sig-bytes');

    const res = await runDesktopPreviewOnboardingGate({
      outDir: join(dir, 'out'),
      dmgDir,
      sha: '1111111',
      channel: 'preview',
      skipPack: true,
      runSoak: async () => ({ ok: true, timings: [] }),
      client,
    });
    assert.equal(res.ok, true);
    assert.equal(res.artifacts.checked, true);
    assert.equal(client.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing or empty DMG/updater signature fails preview artifact integrity before soak', () => {
  const dir = mkdtempSync(join(tmpdir(), 's222-dmg-test-'));
  try {
    assert.throws(() => verifyPreviewArtifacts(join(dir, 'missing')), /preview_artifact_missing/);
    const partial = join(dir, 'partial');
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, 'Cairn.dmg'), 'dmg');
    assert.throws(() => verifyPreviewArtifacts(partial), /preview_artifact_missing.*app\.tar\.gz/);

    writeFileSync(join(partial, 'Cairn.app.tar.gz'), 'tar');
    writeFileSync(join(partial, 'Cairn.app.tar.gz.sig'), '');
    assert.throws(() => verifyPreviewArtifacts(partial), /preview_artifact_corrupt/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fingerprint normalizes volatile ports and timestamps so repeated failures deduplicate', () => {
  const a = buildGateFailureFingerprint(
    'lan_and_tailscale_discovery',
    'GET http://127.0.0.1:41234/api/remote/lan/hosts failed at 2026-12-14T18:01:02Z',
  );
  const b = buildGateFailureFingerprint(
    'lan_and_tailscale_discovery',
    'GET http://127.0.0.1:59876/api/remote/lan/hosts failed at 2026-12-14T19:22:33Z',
  );
  assert.equal(a.fingerprint, b.fingerprint);
});

test('tauri-mac-build.yml wires onboarding-soak-gate with issues: write before publish-release', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'tauri-mac-build.yml'), 'utf8');
  assert.match(yml, /^\s*onboarding-soak-gate:/m);
  assert.match(yml, /desktop-preview-onboarding-gate\.mjs/);
  assert.match(yml, /issues:\s*write/);
  assert.match(yml, /needs:\s*\[decide,\s*build-macos,\s*onboarding-soak-gate\]/);
});

test('a gate failure after an earlier issue was closed files a labelled regression, not an update', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-regression-test-'));
  const client = createFakeIssueClient();
  const broken = async ({ outDir }) => {
    const err = new Error('PLANTED_BREAKAGE: FirstRunSetup deadlock on provider connect');
    writeFileSync(
      join(outDir, 'report.json'),
      JSON.stringify({ ok: false, failedStage: 'first_run_provider', error: err.message }),
    );
    throw err;
  };
  try {
    await runDesktopPreviewOnboardingGate({
      outDir: join(dir, 'run-1'),
      sha: 'abc1234',
      skipPack: true,
      dryRunIssues: false,
      client,
      runSoak: broken,
    }).catch(() => {});
    const first = client.openIssues.splice(0, 1)[0];
    client.closedIssues.push({
      number: first.number,
      body: first.body,
      closedAt: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 5));
    await runDesktopPreviewOnboardingGate({
      outDir: join(dir, 'run-2'),
      sha: 'def5678',
      skipPack: true,
      dryRunIssues: false,
      client,
      runSoak: broken,
    }).catch(() => {});
    assert.equal(client.openIssues.length, 1);
    assert.match(client.openIssues[0].title, /\[regression\]/);
    assert.match(client.openIssues[0].body, new RegExp(`Regression of:\\*\\* #${first.number}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
