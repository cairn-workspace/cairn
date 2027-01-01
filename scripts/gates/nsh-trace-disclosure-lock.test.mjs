import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isPromptApprovalPath } from './prompt-approval-gate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = join(ROOT, 'apps/nsh');
const readApp = (path) => readFileSync(join(APP, path), 'utf8');

const EXPECTED_TRACE_TRIGGER_USERS = [
  'src/features/conversation/RememberedStepRow.tsx',
  'src/features/conversation/TurnSummaryCards.tsx',
  'src/features/conversation/WorkTrace.tsx',
];

const TRACE_DISCLOSURE_FORBIDDEN_PATTERNS = [
  ['hover background fill', /\bhover:bg-/],
  ['active background fill', /\bactive:bg-/],
  ['static background fill', /(?<![\w:-])bg-/],
  ['shadow utility', /(?<![\w-])shadow-/],
  ['inline boxShadow', /\bboxShadow\b/],
  ['rounded background frame', /(?<![\w-])rounded-/],
  ['always-visible closed chevron opacity', /\bopacity-(?!0\b|100\b)[1-9]\d?\b/],
];

const REQUIRED_TRACE_LABEL =
  'export const TRACE_ROW_LABEL = `$' +
  '{TYPE.trace} text-muted-foreground transition-colors duration-150 group-hover:text-foreground`;';
const REQUIRED_CLOSED_CHEVRON =
  '"opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"';

function conversationTsxFiles() {
  const dir = join(APP, 'src/features/conversation');
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tsx'))
    .map((entry) => join(dir, entry.name))
    .sort();
}

function findTraceDisclosureStyleViolations(source) {
  const violations = [];
  if (!source.includes(REQUIRED_TRACE_LABEL)) {
    violations.push('missing exact TRACE_ROW_LABEL with muted resting ink and hover highlight');
  }
  if (!source.includes(REQUIRED_CLOSED_CHEVRON)) {
    violations.push('missing hover-only closed chevron opacity classes');
  }
  for (const [label, pattern] of TRACE_DISCLOSURE_FORBIDDEN_PATTERNS) {
    if (pattern.test(source)) violations.push(label);
  }
  return violations;
}

test('every conversation trace disclosure trigger routes through the single shared primitive', () => {
  const users = conversationTsxFiles()
    .filter((path) => /<TraceDisclosureTrigger\b/.test(readFileSync(path, 'utf8')))
    .map((path) => relative(APP, path))
    .sort();
  assert.deepEqual(users, EXPECTED_TRACE_TRIGGER_USERS);

  for (const rel of EXPECTED_TRACE_TRIGGER_USERS) {
    const src = readApp(rel);
    assert.equal(
      /\bconst\s+ROW_LABEL\s*=/.test(src),
      false,
      `${rel} must import TRACE_ROW_LABEL from src/ui/trace-disclosure.tsx instead of declaring a local ROW_LABEL`,
    );
  }

  for (const rel of [
    'src/features/conversation/WorkTrace.tsx',
    'src/features/conversation/RememberedStepRow.tsx',
  ]) {
    const src = readApp(rel);
    assert.equal(
      /\bFoldChevron\b/.test(src),
      false,
      `${rel} must use TraceDisclosureTrigger instead of importing FoldChevron directly`,
    );
  }

  const summary = readApp('src/features/conversation/TurnSummaryCards.tsx');
  assert.match(summary, /<TraceDisclosureTrigger[\s\S]*?testID="files-changed-trigger"/);
  assert.equal(
    /opacity-65/.test(summary),
    false,
    'TurnSummaryCards.tsx must not render an always-visible opacity-65 chevron on files-changed-trigger',
  );
  assert.equal(
    /files-changed-trigger[\s\S]{0,260}hover:bg-/.test(summary),
    false,
    'TurnSummaryCards.tsx files-changed-trigger must not carry a hover background fill',
  );
});

test('trace-disclosure.tsx keeps zero background/shadow/rounding, subtle text hover highlight, and hover-only chevron', () => {
  const src = readApp('src/ui/trace-disclosure.tsx');
  assert.deepEqual(findTraceDisclosureStyleViolations(src), []);

  // Negative controls: catch every regression class that caused repeat owner corrections.
  const withHoverBg = src.replace(
    'class={`group max-w-full flex-row items-center $' + '{TRIGGER_VARIANT_CLASS[props.variant]}`}',
    'class={`group max-w-full flex-row items-center hover:bg-foreground/[0.055] active:bg-foreground/[0.12] rounded-[7px] $' +
      '{TRIGGER_VARIANT_CLASS[props.variant]}`}',
  );
  assert.deepEqual(findTraceDisclosureStyleViolations(withHoverBg), [
    'hover background fill',
    'active background fill',
    'rounded background frame',
  ]);

  const withShadow = `${src}\nconst x = "shadow-sm";\nconst y = { boxShadow: "0 1px 2px #000" };`;
  assert.deepEqual(findTraceDisclosureStyleViolations(withShadow), [
    'shadow utility',
    'inline boxShadow',
  ]);

  const withStaticChevron = src.replace(
    REQUIRED_CLOSED_CHEVRON,
    '"opacity-55 group-hover:opacity-100"',
  );
  assert.deepEqual(findTraceDisclosureStyleViolations(withStaticChevron), [
    'missing hover-only closed chevron opacity classes',
    'always-visible closed chevron opacity',
  ]);

  const withoutHoverInk = src.replace(' group-hover:text-foreground', '');
  assert.deepEqual(findTraceDisclosureStyleViolations(withoutHoverInk), [
    'missing exact TRACE_ROW_LABEL with muted resting ink and hover highlight',
  ]);
});

test('the trace disclosure primitive and this lock test require owner approval', () => {
  for (const path of [
    'apps/nsh/src/ui/trace-disclosure.tsx',
    'scripts/gates/nsh-trace-disclosure-lock.test.mjs',
  ]) {
    assert.equal(isPromptApprovalPath(path), true, path);
    readFileSync(join(ROOT, path));
  }
});

test('ci.yml and main-safety-net.yml both execute the trace disclosure lock test', () => {
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/main-safety-net.yml']) {
    const content = readFileSync(join(ROOT, rel), 'utf8');
    assert.match(
      content,
      /node --test scripts\/gates\/nsh-trace-disclosure-lock\.test\.mjs/,
      `${rel} must run scripts/gates/nsh-trace-disclosure-lock.test.mjs`,
    );
  }
});
