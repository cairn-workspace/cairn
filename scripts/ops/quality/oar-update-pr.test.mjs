import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildOarUpdatePrBody,
  bumpOarVersionFiles,
  extractDtsSymbolMetadata,
  isPrCreateForbiddenError,
  isVersionMature,
  planOarUpdatePrAction,
  runOarUpdateWorkflow,
  syncPrToGitHub,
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

  it('detects GitHub Actions PR creation permission errors without matching unrelated failures', () => {
    assert.equal(
      isPrCreateForbiddenError(
        new Error(
          'pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)',
        ),
      ),
      true,
    );
    assert.equal(
      isPrCreateForbiddenError({
        stderr: 'GraphQL: GitHub Actions is not permitted to create or approve pull requests',
      }),
      true,
    );
    assert.equal(isPrCreateForbiddenError(new Error('HTTP 500 Internal Server Error')), false);
    assert.equal(isPrCreateForbiddenError(null), false);
  });

  it('falls back to upserting a tracking issue when gh pr create is forbidden by repo policy', () => {
    const ghCalls = [];
    const gitCalls = [];
    const runGit = (args) => {
      gitCalls.push(args);
      if (args[0] === 'status') return 'M pnpm-lock.yaml\n';
      return '';
    };
    const runGh = (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'list') {
        return JSON.stringify([
          { number: 9100, headRefName: 'chore/oar-update-0.160.0', isDraft: true },
        ]);
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        const err = new Error('Command failed: gh pr create');
        err.stderr =
          'pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)';
        throw err;
      }
      if (args[0] === 'issue' && args[1] === 'list') {
        return JSON.stringify([]);
      }
      if (args[0] === 'issue' && args[1] === 'create') {
        return 'https://github.com/cairn-workspace/cairn/issues/9200\n';
      }
      return '';
    };

    const synced = syncPrToGitHub(
      'cairn-workspace/cairn',
      {
        branch: 'chore/oar-update-0.161.0',
        title: 'chore(oar): upgrade @botiverse/oar 0.159.1 -> 0.161.0',
        body: 'Refs #6822\n\n## OAR Upgrade',
        draft: true,
        labels: ['ready-for-agent'],
      },
      { runGh, runGit },
    );

    assert.equal(synced.prNumber, null);
    assert.equal(synced.prCreateForbidden, true);
    assert.equal(synced.fallbackIssueNumber, 9200);
    assert.equal(
      gitCalls.some((c) => c[0] === 'push' && c.includes('chore/oar-update-0.161.0')),
      true,
    );
    const issueCreate = ghCalls.find((c) => c[0] === 'issue' && c[1] === 'create');
    assert.ok(issueCreate);
    assert.equal(issueCreate.includes('ready-for-agent'), true);
    const bodyIdx = issueCreate.indexOf('--body');
    assert.match(
      issueCreate[bodyIdx + 1],
      /https:\/\/github\.com\/cairn-workspace\/cairn\/compare\/main\.\.\.chore\/oar-update-0\.161\.0\?expand=1/,
    );
    const prClose = ghCalls.find((c) => c[0] === 'pr' && c[1] === 'close');
    assert.ok(prClose);
    assert.equal(prClose[2], '9100');
  });

  it('updates an existing fallback tracking issue idempotently when gh pr create stays forbidden', () => {
    const ghCalls = [];
    const synced = syncPrToGitHub(
      'cairn-workspace/cairn',
      {
        branch: 'chore/oar-update-0.161.0',
        title: 'chore(oar): upgrade @botiverse/oar 0.159.1 -> 0.161.0',
        body: 'Refs #6822\n\n## OAR Upgrade',
        draft: true,
        labels: ['ready-for-agent'],
      },
      {
        runGit: () => '',
        runGh: (args) => {
          ghCalls.push(args);
          if (args[0] === 'pr' && args[1] === 'list') return '[]';
          if (args[0] === 'pr' && args[1] === 'create') {
            throw new Error(
              'GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)',
            );
          }
          if (args[0] === 'issue' && args[1] === 'list') {
            return JSON.stringify([
              {
                number: 9200,
                title: '[OAR Upgrade] chore(oar): upgrade @botiverse/oar 0.159.1 -> 0.161.0',
              },
            ]);
          }
          return '';
        },
      },
    );

    assert.equal(synced.prNumber, null);
    assert.equal(synced.prCreateForbidden, true);
    assert.equal(synced.fallbackIssueNumber, 9200);
    assert.equal(
      ghCalls.some((c) => c[0] === 'issue' && c[1] === 'edit' && c[2] === '9200'),
      true,
    );
    assert.equal(
      ghCalls.some((c) => c[0] === 'issue' && c[1] === 'create'),
      false,
    );
  });

  it('rethrows non-permission errors from gh pr create', () => {
    assert.throws(
      () =>
        syncPrToGitHub(
          'cairn-workspace/cairn',
          {
            branch: 'chore/oar-update-0.161.0',
            title: 'chore(oar): upgrade @botiverse/oar 0.159.1 -> 0.161.0',
            body: 'Refs #6822',
            draft: false,
            labels: [],
          },
          {
            runGit: () => '',
            runGh: (args) => {
              if (args[0] === 'pr' && args[1] === 'list') return '[]';
              if (args[0] === 'pr' && args[1] === 'create') {
                throw new Error('HTTP 500 Internal Server Error');
              }
              return '';
            },
          },
        ),
      /HTTP 500 Internal Server Error/,
    );
  });

  it('resolves explicit remote branch lease via ls-remote for existing and new branches', () => {
    const existingSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const existingGitCalls = [];
    syncPrToGitHub(
      'cairn-workspace/cairn',
      {
        branch: 'chore/oar-update-0.161.0',
        title: 'chore(oar): upgrade @botiverse/oar 0.159.1 -> 0.161.0',
        body: 'Refs #6822',
        draft: true,
        labels: [],
      },
      {
        runGit: (args) => {
          existingGitCalls.push(args);
          if (args[0] === 'ls-remote') {
            return `${existingSha}\trefs/heads/chore/oar-update-0.161.0\n`;
          }
          return '';
        },
        runGh: (args) => {
          if (args[0] === 'pr' && args[1] === 'list') return '[]';
          if (args[0] === 'pr' && args[1] === 'create') {
            return 'https://github.com/cairn-workspace/cairn/pull/9410\n';
          }
          return '';
        },
      },
    );
    const existingPush = existingGitCalls.find((c) => c[0] === 'push');
    assert.ok(existingPush);
    assert.equal(
      existingPush.includes(
        `--force-with-lease=refs/heads/chore/oar-update-0.161.0:${existingSha}`,
      ),
      true,
    );

    const newBranchGitCalls = [];
    syncPrToGitHub(
      'cairn-workspace/cairn',
      {
        branch: 'chore/oar-update-0.162.0',
        title: 'chore(oar): upgrade @botiverse/oar 0.161.0 -> 0.162.0',
        body: 'Refs #6822',
        draft: true,
        labels: [],
      },
      {
        runGit: (args) => {
          newBranchGitCalls.push(args);
          return '';
        },
        runGh: (args) => {
          if (args[0] === 'pr' && args[1] === 'list') return '[]';
          if (args[0] === 'pr' && args[1] === 'create') {
            return 'https://github.com/cairn-workspace/cairn/pull/9411\n';
          }
          return '';
        },
      },
    );
    const newBranchPush = newBranchGitCalls.find((c) => c[0] === 'push');
    assert.ok(newBranchPush);
    assert.equal(
      newBranchPush.includes('--force-with-lease=refs/heads/chore/oar-update-0.162.0:'),
      true,
    );
  });

  it('pushes updated OAR branch from a single-branch shallow clone when remote branch already exists', () => {
    const tmp = makeTempDir('cairn-oar-lease-');
    try {
      const bareDir = join(tmp, 'remote.git');
      const seedDir = join(tmp, 'seed');
      const ciDir = join(tmp, 'ci-clone');
      const gitIn = (cwd, args) =>
        execFileSync('git', args, {
          cwd,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        });
      mkdirSync(bareDir, { recursive: true });
      mkdirSync(seedDir, { recursive: true });
      gitIn(bareDir, ['init', '--bare', '--initial-branch=main']);
      gitIn(seedDir, ['init', '--initial-branch=main']);
      gitIn(seedDir, ['remote', 'add', 'origin', bareDir]);
      writeFileSync(join(seedDir, 'package.json'), '{"version":"0.159.1"}\n', 'utf8');
      gitIn(seedDir, ['add', 'package.json']);
      gitIn(seedDir, ['commit', '-m', 'init']);
      gitIn(seedDir, ['push', '-u', 'origin', 'main']);

      gitIn(seedDir, ['checkout', '-b', 'chore/oar-update-0.161.0']);
      writeFileSync(join(seedDir, 'package.json'), '{"version":"0.161.0-day1"}\n', 'utf8');
      gitIn(seedDir, ['commit', '-am', 'day 1']);
      gitIn(seedDir, ['push', '-u', 'origin', 'chore/oar-update-0.161.0']);

      execFileSync(
        'git',
        [
          'clone',
          '--branch',
          'main',
          '--single-branch',
          '--depth',
          '1',
          `file://${bareDir}`,
          ciDir,
        ],
        { encoding: 'utf8' },
      );
      writeFileSync(join(ciDir, 'package.json'), '{"version":"0.161.0-day2"}\n', 'utf8');

      const synced = syncPrToGitHub(
        'cairn-workspace/cairn',
        {
          branch: 'chore/oar-update-0.161.0',
          title: 'chore(oar): upgrade @botiverse/oar 0.159.1 -> 0.161.0',
          body: 'Refs #6822',
          draft: true,
          labels: [],
        },
        {
          runGit: (args) => gitIn(ciDir, args),
          runGh: (args) => {
            if (args[0] === 'pr' && args[1] === 'list') return '[]';
            if (args[0] === 'pr' && args[1] === 'create') {
              return 'https://github.com/cairn-workspace/cairn/pull/9412\n';
            }
            return '';
          },
        },
      );
      assert.equal(synced.prNumber, 9412);
      const remoteContent = gitIn(bareDir, ['show', 'chore/oar-update-0.161.0:package.json']);
      assert.equal(remoteContent.trim(), '{"version":"0.161.0-day2"}');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
