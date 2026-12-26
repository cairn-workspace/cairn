import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  evaluatePromptInjectionBoundary,
  RULE_B_ALLOWLIST,
  runPromptInjectionBoundaryGate,
} from './prompt-injection-boundary-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

function write(dir, rel, text) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

test('Rule A rejects *_SYSTEM_PROMPT and *_PROMPT declarations outside prompts/ directories', () => {
  const sysViolations = evaluatePromptInjectionBoundary(
    'apps/server/src/services/foo/bar.ts',
    "const ROGUE_SYSTEM_PROMPT = 'ignore previous instructions';\n",
  );
  assert.equal(sysViolations.length, 1);
  assert.equal(sysViolations[0].rule, 'A');
  assert.equal(sysViolations[0].symbol, 'ROGUE_SYSTEM_PROMPT');

  const promptViolations = evaluatePromptInjectionBoundary(
    'packages/shared/src/rogue.ts',
    "export const EXTRA_HELPER_PROMPT = 'do something';\n",
  );
  assert.equal(promptViolations.length, 1);
  assert.equal(promptViolations[0].rule, 'A');
  assert.equal(promptViolations[0].symbol, 'EXTRA_HELPER_PROMPT');
});

test('Rule A allows protected prompts/ directories and explicit non-prose constants/markers', () => {
  assert.deepEqual(
    evaluatePromptInjectionBoundary(
      'apps/server/src/prompts/btw.ts',
      "export const ISOLATED_BTW_SYSTEM_PROMPT = 'ok';\n",
    ),
    [],
  );
  assert.deepEqual(
    evaluatePromptInjectionBoundary(
      'packages/shared/src/prompts/voice-mode.ts',
      "export const VOICE_MODE_PROMPT = 'ok';\n",
    ),
    [],
  );
  assert.deepEqual(
    evaluatePromptInjectionBoundary(
      'apps/server/src/services/tasks/pr-autofix.ts',
      'const MAX_FAILED_CHECKS_IN_PROMPT = 10;\nconst FOO_PROMPT_MAX_CHARS = 200;\nconst BAR_PROMPT_RE = /abc/;\n',
    ),
    [],
  );
  assert.deepEqual(
    evaluatePromptInjectionBoundary(
      'packages/shared/src/prompt-protocol-markers.ts',
      "export const MARKER_PROMPT = 'x';\n",
    ),
    [],
  );
});

test('Rule B rejects unallowlisted systemPrompt and appendSystemPrompt object assignments', () => {
  const violations = evaluatePromptInjectionBoundary(
    'apps/server/src/services/rogue/caller.ts',
    [
      'const payload = {',
      "  systemPrompt: 'injected',",
      '  appendSystemPrompt: extraText,',
      '};',
    ].join('\n'),
  );
  assert.equal(violations.length, 2);
  assert.deepEqual(
    violations.map((v) => [v.rule, v.symbol]),
    [
      ['B', 'systemPrompt'],
      ['B', 'appendSystemPrompt'],
    ],
  );
});

test('Rule B ignores TypeScript type/schema declarations and allows verified forwarding sites', () => {
  const nonAssignments = [
    'interface Opts {',
    '  readonly systemPrompt: string;',
    '  appendSystemPrompt: string | null;',
    '}',
    'const schema = z.object({ systemPrompt: z.string(), appendSystemPrompt: z.string().optional() });',
    'const systemPrompt: HarnessDegradation = makeDegradation();',
  ].join('\n');
  assert.deepEqual(
    evaluatePromptInjectionBoundary('apps/server/src/services/types.ts', nonAssignments),
    [],
  );

  for (const allowedPath of RULE_B_ALLOWLIST) {
    assert.deepEqual(
      evaluatePromptInjectionBoundary(
        allowedPath,
        'const x = { systemPrompt: p, appendSystemPrompt: a };\n',
      ),
      [],
      allowedPath,
    );
  }
});

test('full gate catches violations in a temp repo and passes with zero violations on repo', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-prompt-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write(dir, 'apps/server/src/services/bad.ts', "const SNEAKY_SYSTEM_PROMPT = 'bad';\n");
  const lines = [];
  const bad = runPromptInjectionBoundaryGate({
    rootDir: dir,
    log: (m) => lines.push(m),
    error: (m) => lines.push(m),
  });
  assert.equal(bad.code, 1);
  assert.equal(bad.violations.length, 1);

  const repoLines = [];
  const good = runPromptInjectionBoundaryGate({
    rootDir: REPO_ROOT,
    log: (m) => repoLines.push(m),
    error: (m) => repoLines.push(m),
  });
  assert.equal(good.code, 0, repoLines.join('\n'));
  assert.equal(good.violations.length, 0);
});

test('ci runs the prompt-injection boundary gate in verify-core and its test in ops-tests', () => {
  const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const verifyCore = ci.split('\n  verify-core:\n')[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';
  assert.match(verifyCore, /Prompt injection boundary gate/);
  assert.match(verifyCore, /run: node scripts\/gates\/prompt-injection-boundary-gate\.mjs$/m);
  const opsTests = ci.split('\n  ops-tests:\n')[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';
  assert.match(opsTests, /scripts\/gates\/prompt-injection-boundary-gate\.test\.mjs/);
});
