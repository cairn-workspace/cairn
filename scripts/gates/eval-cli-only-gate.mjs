import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '../..');

const ALLOWED_EVAL_TOP_LEVEL_DIRS = new Set([
  'baselines',
  'checks',
  'cli',
  'fakes',
  'harness',
  'scorers',
  'suites',
  'test',
]);

const WORKER_SANDBOX_SUITES = ['worker-tools', 'self-evolution'];

function walkEvalSuiteCodeFiles(dir, rootDir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkEvalSuiteCodeFiles(abs, rootDir));
      continue;
    }
    if (!/\.(?:ts|mjs)$/.test(entry.name) || /\.test\.(?:ts|mjs)$/.test(entry.name)) continue;
    out.push({ rel: relative(rootDir, abs).replaceAll('\\', '/'), abs });
  }
  return out;
}

export function checkEvalCliOnlyInvariants(rootDir = ROOT) {
  const violations = [];
  const evalRoot = join(rootDir, 'eval');

  if (existsSync(join(evalRoot, 'proactivity'))) {
    violations.push('eval/proactivity/ must be retired (non-CLI synthetic prompt suite).');
  }
  if (existsSync(join(evalRoot, 'harness/product-eval-cli.ts'))) {
    violations.push('eval/harness/product-eval-cli.ts must be retired.');
  }
  for (const rel of ['eval/suggest-replies/request.ts', 'eval/suites/suggest-replies/request.ts']) {
    if (existsSync(join(rootDir, rel))) {
      violations.push(`${rel} must be retired (bypassed Coordinator quick-reply path).`);
    }
  }

  if (existsSync(evalRoot)) {
    for (const entry of readdirSync(evalRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (ALLOWED_EVAL_TOP_LEVEL_DIRS.has(entry.name)) continue;
      const dir = join(evalRoot, entry.name);
      if (existsSync(join(dir, 'runner.ts')) || existsSync(join(dir, 'run.ts'))) {
        violations.push(
          `eval/${entry.name}/ contains a runner outside eval/suites/ or eval/checks/. Move it under eval/suites/ (live LLM) or eval/checks/ (deterministic).`,
        );
      }
    }
  }

  const cliIndexPath = join(evalRoot, 'cli/index.ts');
  const cliIndexText = existsSync(cliIndexPath) ? readFileSync(cliIndexPath, 'utf8') : '';
  const rawBypassRe =
    /\breq\s*\([^)]*['"`]\/api\/(?:teams\/[^'"`]*\/chief\/threads|conversations\/[^'"`]*\/messages|todos)/;

  const suitesDir = join(evalRoot, 'suites');
  if (existsSync(suitesDir)) {
    for (const entry of readdirSync(suitesDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const suiteName = entry.name;
      const suiteDir = join(suitesDir, suiteName);
      const runnerRel = `eval/suites/${suiteName}/runner.ts`;
      const runnerAbs = join(suiteDir, 'runner.ts');
      if (!existsSync(runnerAbs)) {
        violations.push(`${runnerRel} is missing.`);
        continue;
      }

      if (cliIndexText && !new RegExp(`['"\`]${suiteName}['"\`]`).test(cliIndexText)) {
        violations.push(
          `eval/suites/${suiteName}/ must be registered in eval/cli/index.ts (cairn eval).`,
        );
      }

      const candidateDriverFiles = [
        'runner.ts',
        'real-coordinator.ts',
        'sandbox-session.ts',
        'real-cli-driver.ts',
      ]
        .map((f) => ({ rel: `eval/suites/${suiteName}/${f}`, abs: join(suiteDir, f) }))
        .filter((f) => existsSync(f.abs));

      let routesThroughCli = false;
      let hasChainMonitor = false;
      for (const file of candidateDriverFiles) {
        const text = readFileSync(file.abs, 'utf8');
        if (
          text.includes('startCairnCliDriver') ||
          text.includes('createWorkerSandboxDriver') ||
          text.includes('runBehaviorCase')
        ) {
          routesThroughCli = true;
        }
        if (
          text.includes('runBehaviorCase') ||
          (text.includes('createEvalChainMonitor') && text.includes('finalizeAndAssert'))
        ) {
          hasChainMonitor = true;
        }
        if (rawBypassRe.test(text)) {
          violations.push(
            `${file.rel} must not bypass Cairn CLI via raw req(..., '/api/...') calls.`,
          );
        }
      }
      if (!routesThroughCli) {
        violations.push(
          `eval/suites/${suiteName}/ must route user actions through startCairnCliDriver or runBehaviorCase.`,
        );
      }
      if (!hasChainMonitor) {
        violations.push(
          `eval/suites/${suiteName}/ must monitor the whole chain via createEvalChainMonitor or runBehaviorCase.`,
        );
      }
    }
  }

  for (const rel of ['eval/suites/memory/runner.ts', 'eval/suites/memory/grader.ts']) {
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

  for (const rel of ['eval/suites/worker-tools/runner.ts', 'eval/suites/worker-tools/schema.ts']) {
    const abs = join(rootDir, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'utf8');
    if (/['"]synthetic['"]/.test(text) || /\bcreateModelDriver\b/.test(text)) {
      violations.push(
        `${rel} must not contain retired --mode synthetic / createModelDriver bypass.`,
      );
    }
  }

  if (existsSync(join(evalRoot, 'suites/reply-drawing/model.ts'))) {
    violations.push(
      'eval/suites/reply-drawing/model.ts must be retired (legacy raw <tool_call> shim parser).',
    );
  }

  if (existsSync(join(evalRoot, 'suites/memory/http-model.ts'))) {
    violations.push(
      'eval/suites/memory/http-model.ts must be retired (ad-hoc HTTP model shim; route via packages/oar-runtime ACP or CLI).',
    );
  }

  for (const suiteName of WORKER_SANDBOX_SUITES) {
    const legacyRel = `eval/suites/${suiteName}/real-cli-driver.ts`;
    if (existsSync(join(rootDir, legacyRel))) {
      violations.push(
        `${legacyRel} must be retired in favor of shared eval/harness/worker-sandbox-driver.ts.`,
      );
    }
  }

  const sharedDriverRel = 'eval/harness/worker-sandbox-driver.ts';
  const sharedDriverAbs = join(rootDir, sharedDriverRel);
  if (existsSync(sharedDriverAbs)) {
    const text = readFileSync(sharedDriverAbs, 'utf8');
    if (!text.includes('connectOarMachineRunner')) {
      violations.push(
        `${sharedDriverRel} must execute tasks via real connectOarMachineRunner daemon.`,
      );
    }
    if (/subscribeMachine\s*\(/.test(text)) {
      violations.push(`${sharedDriverRel} must not use fake machineHub.subscribeMachine bypass.`);
    }
  }

  for (const dir of [suitesDir, join(evalRoot, 'harness')]) {
    if (!existsSync(dir)) continue;
    for (const file of walkEvalSuiteCodeFiles(dir, rootDir)) {
      const text = readFileSync(file.abs, 'utf8');
      if (/\bDOUBAO_SHIM_SYSTEM_PROMPT\b/.test(text) || /\brunDoubaoPrompt\b/.test(text)) {
        violations.push(
          `${file.rel} must route Doubao through packages/oar-runtime ACP instead of a parallel text JSON shim (#7207).`,
        );
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

function runCli() {
  const result = checkEvalCliOnlyInvariants(ROOT);
  if (!result.ok) {
    console.error('[eval-cli-only-gate] FAIL:');
    for (const v of result.violations) console.error(`  - ${v}`);
    console.error(
      'See docs/ops/eval-playbook.md; re-run `node scripts/gates/eval-cli-only-gate.mjs`.',
    );
    process.exit(1);
  }
  console.log('[eval-cli-only-gate] PASS: all live evals enforce Cairn CLI + real daemon.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli();
}
