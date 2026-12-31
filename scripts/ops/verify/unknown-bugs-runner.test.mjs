import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateSuiteExitCode, runUnattendedSuite } from './unknown-bugs-runner.mjs';
import {
  buildRemoteTsxEvalCommand,
  resolveLocalTsxInvocation,
} from './unknown-bugs-verify-harness.mjs';

describe('unknown-bugs-runner failure surfacing and tsx resolution', () => {
  it('resolves local tsx from repo checkout node_modules before falling back to pnpm', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ub-tsx-'));
    try {
      const rootBin = join(dir, 'node_modules', '.bin', 'tsx');
      mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(rootBin, '');
      const resolved = resolveLocalTsxInvocation(dir);
      assert.equal(resolved.command, rootBin);
      assert.deepEqual(resolved.prefixArgs, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds remote macmini command probing repo tsx candidates without hardcoding daemon cli.mjs', () => {
    const cmd = buildRemoteTsxEvalCommand({
      nodeBin: '/usr/local/bin/node',
      repoDir: '/tmp/cairn-repo',
      codeB64: Buffer.from('console.log(1)', 'utf8').toString('base64'),
    });
    assert.ok(cmd.includes('node_modules/.bin/tsx'));
    assert.ok(cmd.includes('pnpm'));
    assert.ok(!cmd.includes('TSX="$REPO/apps/daemon/node_modules/tsx/dist/cli.mjs";'));
  });

  it('records explicit failure and returns non-zero exit code when assumption matrix throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ub-run-'));
    try {
      const out = await runUnattendedSuite({
        repoRoot: dir,
        ledgerPath: join(dir, 'ledger.jsonl'),
        onlySource: 'assumption_matrix',
        includeHostLogs: false,
        recordLedger: false,
        deps: {
          startEphemeralVerifyStack: async () => ({
            structuredErrorLogPath: join(dir, 'err.jsonl'),
            stop: async () => {},
          }),
          runRealAssumptionMatrix: async () => {
            throw new Error('MODULE_NOT_FOUND: cannot find tsx');
          },
        },
      });
      assert.equal(out.ok, false);
      assert.ok(out.executionErrors.some((msg) => msg.includes('MODULE_NOT_FOUND')));
      assert.ok(out.assumptionMatrix.findings >= 1);
      assert.equal(evaluateSuiteExitCode(out), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns non-zero exit code when assumption matrix executes 0 cases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ub-zero-'));
    try {
      const out = await runUnattendedSuite({
        repoRoot: dir,
        ledgerPath: join(dir, 'ledger.jsonl'),
        onlySource: 'assumption_matrix',
        includeHostLogs: false,
        recordLedger: false,
        deps: {
          startEphemeralVerifyStack: async () => ({
            structuredErrorLogPath: join(dir, 'err.jsonl'),
            stop: async () => {},
          }),
          runRealAssumptionMatrix: async () => ({
            totalCases: 0,
            findings: [],
            realVerifyStack: true,
          }),
        },
      });
      assert.equal(out.ok, false);
      assert.ok(out.executionErrors.length >= 1);
      assert.equal(evaluateSuiteExitCode(out), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns non-zero exit code when differential runner fails with non-zero exitCode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ub-diff-'));
    try {
      const out = await runUnattendedSuite({
        repoRoot: dir,
        ledgerPath: join(dir, 'ledger.jsonl'),
        onlySource: 'differential_runs',
        includeHostLogs: false,
        recordLedger: false,
        deps: {
          startEphemeralVerifyStack: async () => ({
            structuredErrorLogPath: join(dir, 'err.jsonl'),
            stop: async () => {},
          }),
          runRealDifferentialRuns: async () => ({
            runs: [
              {
                label: 'tw-dev-runtime/shared-tsx',
                exitCode: 0,
                status: 'completed',
                payload: '{}',
              },
              {
                label: 'macmini-runner/darwin-node',
                exitCode: 1,
                status: 'failed',
                payload: 'Error: Cannot find module tsx',
              },
            ],
            diffs: [{ fingerprint: 'fp1', reasons: ['exit_code_mismatch'] }],
          }),
        },
      });
      assert.equal(out.ok, false);
      assert.ok(out.executionErrors.some((msg) => msg.includes('macmini-runner/darwin-node')));
      assert.equal(evaluateSuiteExitCode(out), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
