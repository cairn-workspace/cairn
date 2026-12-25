import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildOarUpdatePrBody,
  bumpOarVersionFiles,
  extractDtsSymbolMetadata,
  isVersionMature,
  planOarUpdatePrAction,
  runOarUpdateWorkflow,
} from './oar-update-pr.mjs';

const makeTempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

describe('oar-update-pr (#6840)', () => {
  it('waits when npm version is younger than 24 hours', () => {
    const nowMs = Date.parse('2026-12-25T12:00:00Z');
    assert.equal(isVersionMature(Date.parse('2026-12-25T00:00:00Z'), nowMs), false);
    assert.equal(isVersionMature(Date.parse('2026-12-24T11:59:59Z'), nowMs), true);
  });

  it('enforces one branch and one PR per version and supersedes older open PRs', () => {
    const createPlan = planOarUpdatePrAction({
      targetVersion: '0.158.0',
      openPrs: [
        { number: 6901, headRefName: 'chore/oar-update-0.157.0', isDraft: true },
        { number: 6902, headRefName: 'feat/unrelated', isDraft: false },
      ],
    });
    assert.equal(createPlan.branch, 'chore/oar-update-0.158.0');
    assert.equal(createPlan.action, 'create');
    assert.deepEqual(createPlan.supersededPrNumbers, [6901]);

    const updatePlan = planOarUpdatePrAction({
      targetVersion: '0.158.0',
      openPrs: [{ number: 6910, headRefName: 'chore/oar-update-0.158.0', isDraft: true }],
    });
    assert.equal(updatePlan.action, 'update');
    assert.equal(updatePlan.existingPrNumber, 6910);
    assert.deepEqual(updatePlan.supersededPrNumbers, []);
  });

  it('extracts symbol types and JSDoc comments and renders 0.154.0 -> 0.158.0 checklist PR body', () => {
    const dir = makeTempDir('oar-dts-meta-');
    try {
      mkdirSync(join(dir, 'dist', 'contracts'), { recursive: true });
      writeFileSync(
        join(dir, 'dist', 'index.d.ts'),
        `/** Switch the active model on a running session. */\nexport declare function switchSessionModel(id: string, model: string): Promise<void>;\n`,
      );
      writeFileSync(
        join(dir, 'dist', 'contracts', 'model.d.ts'),
        `export interface ModelEntry {\n  /** Human-readable description of each thinking effort level. */\n  effortDetails?: { id: string; description?: string }[];\n}\n`,
      );
      const meta = extractDtsSymbolMetadata(dir);
      const fnMeta = meta.get('root-export:switchSessionModel');
      assert.ok(fnMeta);
      assert.match(fnMeta.typeText, /switchSessionModel/);
      assert.match(fnMeta.docComment, /Switch the active model/);
      const fieldMeta = meta.get('reported:ModelEntry.effortDetails');
      assert.ok(fieldMeta);
      assert.match(fieldMeta.typeText, /effortDetails/);
      assert.match(fieldMeta.docComment, /thinking effort level/);

      const body = buildOarUpdatePrBody({
        fromVersion: '0.154.0',
        toVersion: '0.158.0',
        patchApplied: true,
        checksPassed: false,
        failureOutput: '',
        unclassifiedItems: [
          {
            key: 'root-export:switchSessionModel',
            typeText: fnMeta.typeText,
            docComment: fnMeta.docComment,
          },
          {
            key: 'reported:ModelEntry.effortDetails',
            typeText: fieldMeta.typeText,
            docComment: fieldMeta.docComment,
          },
        ],
      });
      assert.match(body, /Refs #6822/);
      assert.match(body, /- \[ \] `root-export:switchSessionModel`/);
      assert.match(body, /- \[ \] `reported:ModelEntry\.effortDetails`/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens a draft PR labelled ready-for-agent with failing output when patch fails to apply', async () => {
    const dir = makeTempDir('oar-patch-fail-');
    try {
      mkdirSync(join(dir, 'patches'), { recursive: true });
      mkdirSync(join(dir, 'packages', 'shared'), { recursive: true });
      writeFileSync(
        join(dir, 'packages', 'shared', 'package.json'),
        JSON.stringify(
          { name: '@cairn/shared', dependencies: { '@botiverse/oar': '0.154.0' } },
          null,
          2,
        ),
      );
      writeFileSync(
        join(dir, 'pnpm-workspace.yaml'),
        `patchedDependencies:\n  "@botiverse/oar@0.154.0": patches/@botiverse__oar@0.154.0.patch\n`,
      );
      writeFileSync(join(dir, 'patches', '@botiverse__oar@0.154.0.patch'), 'diff --git a/x b/x\n');

      const bumped = bumpOarVersionFiles(dir, '0.154.0', '0.158.0');
      assert.equal(bumped.renamedPatch, true);
      assert.equal(existsSync(join(dir, 'patches', '@botiverse__oar@0.158.0.patch')), true);

      const result = await runOarUpdateWorkflow({
        rootDir: dir,
        fromVersion: '0.154.0',
        toVersion: '0.158.0',
        publishedAtMs: Date.now() - 48 * 3600 * 1000,
        dryRun: true,
        runInstall: () => ({ ok: false, output: 'ERR_PNPM_PATCH_FAILED Hunk #1 FAILED' }),
        runAudit: () => ({
          ok: false,
          unclassified: [{ key: 'reported:ModelEntry.newField' }],
          output: 'FAIL',
        }),
        extractMetadata: () =>
          new Map([
            [
              'reported:ModelEntry.newField',
              {
                key: 'reported:ModelEntry.newField',
                typeText: 'newField?: boolean',
                docComment: 'Added in 0.158.0',
              },
            ],
          ]),
      });
      assert.equal(result.draft, true);
      assert.deepEqual(result.labels, ['ready-for-agent']);
      assert.equal(result.patchApplied, false);
      assert.match(result.body, /ERR_PNPM_PATCH_FAILED/);
      assert.match(result.body, /- \[ \] `reported:ModelEntry\.newField`/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps PR as draft when unclassified field fails audit and marks non-draft when clean', async () => {
    const dir = makeTempDir('oar-audit-states-');
    try {
      const unclassified = await runOarUpdateWorkflow({
        rootDir: dir,
        fromVersion: '0.154.0',
        toVersion: '0.158.0',
        publishedAtMs: Date.now() - 48 * 3600 * 1000,
        dryRun: true,
        skipBump: true,
        runInstall: () => ({ ok: true, output: 'Done' }),
        runAudit: () => ({
          ok: false,
          unclassified: [{ key: 'reported:UsageLimits.resetWindow' }],
          output: 'FAIL',
        }),
        extractMetadata: () =>
          new Map([
            [
              'reported:UsageLimits.resetWindow',
              {
                key: 'reported:UsageLimits.resetWindow',
                typeText: 'resetWindow?: string',
                docComment: 'Reset window',
              },
            ],
          ]),
      });
      assert.equal(unclassified.auditOk, false);
      assert.equal(unclassified.draft, true);
      assert.deepEqual(unclassified.labels, ['ready-for-agent']);

      const clean = await runOarUpdateWorkflow({
        rootDir: dir,
        fromVersion: '0.154.0',
        toVersion: '0.158.0',
        publishedAtMs: Date.now() - 48 * 3600 * 1000,
        dryRun: true,
        skipBump: true,
        runInstall: () => ({ ok: true, output: 'Done' }),
        runAudit: () => ({ ok: true, unclassified: [], output: 'PASS' }),
        extractMetadata: () => new Map(),
      });
      assert.equal(clean.draft, false);
      assert.deepEqual(clean.labels, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
