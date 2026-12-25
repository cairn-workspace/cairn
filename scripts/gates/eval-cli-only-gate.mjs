import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '../..');

export function checkEvalCliOnlyInvariants(rootDir = ROOT) {
  const violations = [];

  if (existsSync(join(rootDir, 'eval/proactivity'))) {
    violations.push('eval/proactivity/ must be retired (non-CLI synthetic prompt suite).');
  }

  for (const rel of ['eval/memory/runner.ts', 'eval/memory/grader.ts']) {
    const abs = join(rootDir, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'utf8');
    if (
      /mode\s*===\s*['"]prompt['"]|['"]prompt['"]\s*\|/.test(text) ||
      /\| ['"]prompt['"]/.test(text)
    ) {
      violations.push(`${rel} must not contain retired --mode prompt code paths.`);
    }
  }

  for (const rel of ['eval/worker-tools/runner.ts', 'eval/worker-tools/schema.ts']) {
    const abs = join(rootDir, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'utf8');
    if (/['"]synthetic['"]/.test(text) || /\bcreateModelDriver\b/.test(text)) {
      violations.push(
        `${rel} must not contain retired --mode synthetic / createModelDriver bypass.`,
      );
    }
  }

  const cliRequiredRunners = [
    'eval/behavior/runner.ts',
    'eval/memory/real-coordinator.ts',
    'eval/worker-tools/real-cli-driver.ts',
  ];
  const rawBypassRe =
    /\breq\s*\([^)]*['"`]\/api\/(?:teams\/[^'"`]*\/chief\/threads|conversations\/[^'"`]*\/messages|todos)/;

  for (const rel of cliRequiredRunners) {
    const abs = join(rootDir, rel);
    if (!existsSync(abs)) {
      violations.push(`${rel} is missing.`);
      continue;
    }
    const text = readFileSync(abs, 'utf8');
    if (!text.includes('startCairnCliDriver')) {
      violations.push(`${rel} must route user actions through startCairnCliDriver.`);
    }
    if (rawBypassRe.test(text)) {
      violations.push(`${rel} must not bypass Cairn CLI via raw req(..., '/api/...') calls.`);
    }
  }

  const wtDriverPath = join(rootDir, 'eval/worker-tools/real-cli-driver.ts');
  if (existsSync(wtDriverPath)) {
    const text = readFileSync(wtDriverPath, 'utf8');
    if (!text.includes('connectOarMachineRunner')) {
      violations.push(
        'eval/worker-tools/real-cli-driver.ts must execute tasks via real connectOarMachineRunner daemon.',
      );
    }
    if (/subscribeMachine\s*\(/.test(text)) {
      violations.push(
        'eval/worker-tools/real-cli-driver.ts must not use fake machineHub.subscribeMachine bypass.',
      );
    }
  }

  return { ok: violations.length === 0, violations };
}

function runCli() {
  const result = checkEvalCliOnlyInvariants(ROOT);
  if (!result.ok) {
    console.error('[eval-cli-only-gate] FAIL:');
    for (const v of result.violations) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log('[eval-cli-only-gate] PASS: all live evals enforce Cairn CLI + real daemon.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli();
}
