import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditOarCoverage, planDriftIssueAction } from './oar-drift-audit.mjs';
import './oar-update-pr.test.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = join(ROOT, 'scripts', 'ops', 'quality', 'oar-drift-audit.mjs');
const MANIFEST = join(ROOT, 'scripts', 'ops', 'quality', 'oar-coverage-manifest.json');

describe('s248 oar-drift-audit compiler-grade coverage & plant-and-catch', () => {
  it('passes strict audit on the real Cairn repo with >0 runtime calls for newly adopted OAR helpers', () => {
    const report = auditOarCoverage({ rootDir: ROOT, manifestPath: MANIFEST });
    assert.equal(report.ok, true);
    assert.equal(report.totals.unclassified, 0);
    assert.equal(report.totals.zeroCalls, 0);
    assert.equal(report.totals.stale, 0);
    assert.ok(report.totals.universe >= 100);

    for (const key of [
      'root-export:createOpencodeProviderAuth',
      'root-export:createQwenProviderAuth',
      'root-export:createPiCliProviderAuth',
      'root-export:openVoyage',
    ]) {
      const hit = report.used.find((entry) => entry.key === key);
      assert.ok(hit && hit.callCount > 0, `expected >0 runtime calls for ${key}`);
    }
  });

  it('catches planted import-type-only fake reuse via AST non-type call counting', () => {
    const dir = mkdtempSync(join(tmpdir(), 's248-plant-fake-reuse-'));
    try {
      const srcDir = join(dir, 'packages', 'fake-pkg', 'src');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(
        join(srcDir, 'fake.ts'),
        `import type { openVoyage } from '@botiverse/oar';\nexport type FakeFn = typeof openVoyage;\n`,
      );
      const baseManifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
      const plantedManifestPath = join(dir, 'manifest.json');
      for (const key of Object.keys(baseManifest.entries)) {
        baseManifest.entries[key] = {
          status: 'exempt',
          reason: 'Synthetic fixture exemption for plant-and-catch test',
        };
      }
      baseManifest.entries['root-export:openVoyage'] = { status: 'used' };
      writeFileSync(plantedManifestPath, JSON.stringify(baseManifest, null, 2));

      let failed = false;
      let stdout = '';
      try {
        execFileSync(
          process.execPath,
          [SCRIPT, '--strict', '--json', '--root', dir, '--manifest', plantedManifestPath],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (err) {
        failed = true;
        stdout = String(err.stdout ?? '');
      }
      assert.equal(
        failed,
        true,
        'expected strict audit to exit non-zero on import-type-only fake reuse',
      );
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, false);
      assert.ok(parsed.zeroCalls.some((item) => item.key === 'root-export:openVoyage'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches unclassified OAR symbols (U - Used - Exempt != empty) and npm version lag', () => {
    const dir = mkdtempSync(join(tmpdir(), 's248-plant-drift-'));
    try {
      const manifestCopy = JSON.parse(readFileSync(MANIFEST, 'utf8'));
      delete manifestCopy.entries['root-export:openVoyage'];
      const manifestPath = join(dir, 'manifest.json');
      writeFileSync(manifestPath, JSON.stringify(manifestCopy, null, 2));

      const report = auditOarCoverage({
        rootDir: ROOT,
        manifestPath,
        latestVersion: '9.9.9',
      });
      assert.equal(report.ok, false);
      assert.equal(report.npmVersionDrift, true);
      assert.ok(report.unclassified.some((item) => item.key === 'root-export:openVoyage'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches a reported model field that Cairn never reads, and an exemption for one it does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oar-reported-fields-'));
    try {
      const srcDir = join(dir, 'packages', 'oar-runtime', 'src');
      mkdirSync(srcDir, { recursive: true });
      const source = join(srcDir, 'models.ts');
      const audit = (body, status) => {
        writeFileSync(source, body);
        const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
        manifest.entries['reported:ModelEntry.defaultEffort'] =
          status === 'used' ? { status } : { status, reason: 'Synthetic fixture exemption' };
        const manifestPath = join(dir, 'manifest.json');
        writeFileSync(manifestPath, JSON.stringify(manifest));
        return auditOarCoverage({ rootDir: dir, manifestPath });
      };
      const flagged = (items) =>
        items.some((item) => item.key === 'reported:ModelEntry.defaultEffort');
      const drops = 'export const level = (model) => ({ levels: model.effortLevels });';
      const writes = 'export const level = (model) => ({ defaultEffort: model.id });';
      const reads = 'export const level = (model) => ({ preset: model.defaultEffort });';
      const unpacks = 'export const level = ({ defaultEffort }) => defaultEffort;';

      assert.equal(flagged(audit(drops, 'used').zeroCalls), true);
      assert.equal(flagged(audit(writes, 'used').zeroCalls), true);
      assert.equal(flagged(audit(reads, 'used').zeroCalls), false);
      assert.equal(flagged(audit(unpacks, 'used').zeroCalls), false);
      assert.equal(flagged(audit(drops, 'exempt').readThoughExempt), false);
      assert.equal(flagged(audit(reads, 'exempt').readThoughExempt), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('plans a single deduplicated living GitHub issue (create -> edit -> close -> noop)', () => {
    const cleanReport = auditOarCoverage({ rootDir: ROOT, manifestPath: MANIFEST });
    assert.deepEqual(planDriftIssueAction(cleanReport, []), { action: 'noop' });

    const closePlan = planDriftIssueAction(cleanReport, [{ number: 42, title: 'old drift' }]);
    assert.equal(closePlan.action, 'close');
    assert.deepEqual(closePlan.issueNumbers, [42]);

    const driftedReport = auditOarCoverage({
      rootDir: ROOT,
      manifestPath: MANIFEST,
      latestVersion: '9.9.9',
    });
    const createPlan = planDriftIssueAction(driftedReport, []);
    assert.equal(createPlan.action, 'create');
    assert.equal(createPlan.label, 'auto:oar-drift');

    const editPlan = planDriftIssueAction(driftedReport, [
      { number: 42, title: 'existing' },
      { number: 45, title: 'dup' },
    ]);
    assert.equal(editPlan.action, 'edit');
    assert.equal(editPlan.issueNumber, 42);
    assert.deepEqual(editPlan.duplicateNumbers, [45]);
  });
});
