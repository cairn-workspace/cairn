import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEvalCliOnlyInvariants } from './eval-cli-only-gate.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../..');

test('checkEvalCliOnlyInvariants catches retired proactivity, prompt/synthetic modes, raw req bypass, and fake daemon', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'eval-cli-only-neg-'));
  try {
    mkdirSync(join(tmp, 'eval/proactivity'), { recursive: true });
    mkdirSync(join(tmp, 'eval/memory'), { recursive: true });
    mkdirSync(join(tmp, 'eval/worker-tools'), { recursive: true });
    mkdirSync(join(tmp, 'eval/behavior'), { recursive: true });
    writeFileSync(join(tmp, 'eval/memory/runner.ts'), "if (mode === 'prompt') {}");
    writeFileSync(join(tmp, 'eval/worker-tools/runner.ts'), "export const mode = 'synthetic';");
    writeFileSync(
      join(tmp, 'eval/behavior/runner.ts'),
      "await req(s.app, 'POST', '/api/teams/1/chief/threads', {});",
    );
    writeFileSync(
      join(tmp, 'eval/memory/real-coordinator.ts'),
      "await req(s.app, 'POST', '/api/teams/1/chief/threads', {});",
    );
    writeFileSync(
      join(tmp, 'eval/worker-tools/real-cli-driver.ts'),
      's.machineHub.subscribeMachine(t, m, () => {});',
    );

    const res = checkEvalCliOnlyInvariants(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.includes('eval/proactivity')));
    assert.ok(res.violations.some((v) => v.includes('--mode prompt')));
    assert.ok(res.violations.some((v) => v.includes('--mode synthetic')));
    assert.ok(res.violations.some((v) => v.includes('eval/behavior/runner.ts')));
    assert.ok(res.violations.some((v) => v.includes('eval/memory/real-coordinator.ts')));
    assert.ok(res.violations.some((v) => v.includes('connectOarMachineRunner')));
    assert.ok(res.violations.some((v) => v.includes('subscribeMachine')));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('eval-cli-only-gate passes on current repository', () => {
  const output = execFileSync(
    process.execPath,
    [join(ROOT, 'scripts/gates/eval-cli-only-gate.mjs')],
    {
      cwd: ROOT,
      encoding: 'utf8',
    },
  );
  assert.match(output, /\[eval-cli-only-gate\] PASS/);
});
