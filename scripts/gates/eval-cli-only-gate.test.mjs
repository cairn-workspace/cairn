import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEvalCliOnlyInvariants } from './eval-cli-only-gate.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../..');

test('checkEvalCliOnlyInvariants catches retired paths, prompt/synthetic modes, raw req bypass, fake daemon, and rogue/unregistered suites', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'eval-cli-only-neg-'));
  try {
    mkdirSync(join(tmp, 'eval/proactivity'), { recursive: true });
    mkdirSync(join(tmp, 'eval/harness'), { recursive: true });
    mkdirSync(join(tmp, 'eval/cli'), { recursive: true });
    mkdirSync(join(tmp, 'eval/rogue-suite'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/memory'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/worker-tools'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/coordinator'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/suggest-replies'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/reply-drawing'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/unclosed-monitor'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/unregistered'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/missing-runner'), { recursive: true });
    mkdirSync(join(tmp, 'eval/suites/fake-runner'), { recursive: true });

    writeFileSync(join(tmp, 'eval/harness/product-eval-cli.ts'), '');
    writeFileSync(join(tmp, 'eval/suites/suggest-replies/request.ts'), '');
    writeFileSync(join(tmp, 'eval/suites/suggest-replies/runner.ts'), 'startCairnCliDriver();');
    writeFileSync(join(tmp, 'eval/rogue-suite/runner.ts'), 'startCairnCliDriver();');
    writeFileSync(
      join(tmp, 'eval/cli/index.ts'),
      "const s = ['coordinator', 'memory', 'worker-tools', 'suggest-replies', 'reply-drawing', 'unclosed-monitor', 'fake-runner'];",
    );
    writeFileSync(join(tmp, 'eval/suites/memory/runner.ts'), "if (mode === 'prompt') {}");
    writeFileSync(
      join(tmp, 'eval/suites/worker-tools/runner.ts'),
      "export const mode = 'synthetic';",
    );
    writeFileSync(
      join(tmp, 'eval/suites/coordinator/runner.ts'),
      "await req(s.app, 'POST', '/api/teams/1/chief/threads', {}); runDoubaoPrompt();",
    );
    writeFileSync(
      join(tmp, 'eval/suites/memory/real-coordinator.ts'),
      "await req(s.app, 'POST', '/api/teams/1/chief/threads', {});",
    );
    writeFileSync(
      join(tmp, 'eval/suites/worker-tools/real-cli-driver.ts'),
      'export const duplicate = true;',
    );
    writeFileSync(
      join(tmp, 'eval/harness/worker-sandbox-driver.ts'),
      's.machineHub.subscribeMachine(t, m, () => {});',
    );
    writeFileSync(
      join(tmp, 'eval/suites/reply-drawing/model.ts'),
      'export const call = () => runDoubaoPrompt({});',
    );
    writeFileSync(
      join(tmp, 'eval/suites/memory/http-model.ts'),
      'export const call = () => runDoubaoPrompt({});',
    );
    writeFileSync(
      join(tmp, 'eval/harness/cli-model.ts'),
      'export async function runDoubaoPrompt() {}',
    );
    writeFileSync(join(tmp, 'eval/suites/reply-drawing/runner.ts'), 'runBehaviorCase();');
    writeFileSync(
      join(tmp, 'eval/suites/unclosed-monitor/runner.ts'),
      'startCairnCliDriver(); createEvalChainMonitor({});',
    );
    writeFileSync(join(tmp, 'eval/suites/unregistered/runner.ts'), 'runBehaviorCase();');
    writeFileSync(join(tmp, 'eval/suites/fake-runner/runner.ts'), 'console.log("fake");');

    const res = checkEvalCliOnlyInvariants(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.includes('eval/proactivity')));
    assert.ok(res.violations.some((v) => v.includes('product-eval-cli.ts')));
    assert.ok(res.violations.some((v) => v.includes('suggest-replies/request.ts')));
    assert.ok(res.violations.some((v) => v.includes('eval/rogue-suite/')));
    assert.ok(res.violations.some((v) => v.includes('eval/suites/missing-runner/runner.ts')));
    assert.ok(res.violations.some((v) => v.includes('eval/suites/unregistered/')));
    assert.ok(res.violations.some((v) => v.includes('eval/suites/fake-runner/')));
    assert.ok(res.violations.some((v) => v.includes('createEvalChainMonitor')));
    assert.ok(res.violations.some((v) => v.includes('--mode prompt')));
    assert.ok(res.violations.some((v) => v.includes('--mode synthetic')));
    assert.ok(res.violations.some((v) => v.includes('eval/suites/coordinator/runner.ts')));
    assert.ok(res.violations.some((v) => v.includes('eval/suites/reply-drawing/model.ts')));
    assert.ok(res.violations.some((v) => v.includes('eval/suites/memory/http-model.ts')));
    assert.ok(res.violations.some((v) => v.includes('eval/harness/cli-model.ts')));
    assert.ok(
      res.violations.some(
        (v) => v.includes('eval/suites/unclosed-monitor/') && v.includes('createEvalChainMonitor'),
      ),
    );
    assert.ok(res.violations.some((v) => v.includes('packages/oar-runtime ACP')));
    assert.ok(res.violations.some((v) => v.includes('eval/suites/memory/real-coordinator.ts')));
    assert.ok(res.violations.some((v) => v.includes('connectOarMachineRunner')));
    assert.ok(res.violations.some((v) => v.includes('subscribeMachine')));
    assert.ok(
      res.violations.some((v) => v.includes('eval/suites/worker-tools/real-cli-driver.ts')),
    );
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
