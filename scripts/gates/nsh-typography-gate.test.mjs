import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = join(REPO_ROOT, 'apps/nsh');

function collectSources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || entry.name === 'target' || entry.name === 'node_modules') {
      return [];
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collectSources(full);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [full] : [];
  });
}

test('zero half-pixel font or leading sizes in apps/nsh', () => {
  const files = collectSources(APP);
  assert.ok(files.length > 20);
  const decimalFontRe = /(?:text|leading)-\[\d+\.\d+px\]|(?:fontSize|lineHeight)\s*:\s*\d+\.\d+/g;
  const hits = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    const matches = src.match(decimalFontRe);
    if (matches && matches.length > 0) {
      hits.push(`${relative(APP, file)}: ${[...new Set(matches)].join(', ')}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('typography-tokens.ts is the single source of truth for typography rules', () => {
  const tokensPath = join(APP, 'src/ui/typography-tokens.ts');
  assert.ok(existsSync(tokensPath), 'apps/nsh/src/ui/typography-tokens.ts must exist');
  const src = readFileSync(tokensPath, 'utf8');
  for (const symbol of [
    'TABULAR_NUMS_STYLE',
    'NBSP',
    'DISPLAY_HEADING',
    'CONVERSATION_MEASURE',
    'PROSE_TYPOGRAPHY',
    'MARKDOWN_TYPOGRAPHY_STYLES',
    'opticalCenterStyle',
  ]) {
    assert.match(src, new RegExp(`export\\s+(?:const|function)\\s+${symbol}\\b`));
  }
  assert.match(src, /text-\[15px\]\s+leading-\[24px\]/);
  assert.match(src, /text-\[13px\]\s+leading-\[18px\]/);
  assert.match(src, /max-w-\[760px\]/);
  assert.match(src, /max-w-\[680px\]/);
  assert.match(src, /inlineCodePx:\s*13\b/);
  assert.match(src, /code:\s*\{[^}]*fontSize:\s*(?:13|PROSE_TYPOGRAPHY\.inlineCodePx)\b/);
});

test('conversation reading measure, reply prose, markdown styles, and tool traces use shared typography tokens', () => {
  const surfaceTokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  assert.match(surfaceTokens, /from\s+"\.\/typography-tokens"/);
  assert.match(surfaceTokens, /export const READING = PROSE_TYPOGRAPHY\.reading/);

  const pane = readFileSync(join(APP, 'src/components/ConversationPane.tsx'), 'utf8');
  assert.match(pane, /CONVERSATION_MEASURE/);
  assert.doesNotMatch(pane, /max-w-\[880px\]/);
  assert.doesNotMatch(pane, /max-w-\[820px\]/);

  const parts = readFileSync(join(APP, 'src/components/ConversationMessageParts.tsx'), 'utf8');
  assert.match(parts, /CONVERSATION_MEASURE\.proseClass/);

  const mdStyles = readFileSync(join(APP, 'src/ui/reply-markdown-styles.ts'), 'utf8');
  assert.match(mdStyles, /MARKDOWN_TYPOGRAPHY_STYLES/);

  const trace = readFileSync(join(APP, 'src/components/WorkTrace.tsx'), 'utf8');
  assert.match(trace, /PROSE_TYPOGRAPHY\.trace/);
  assert.doesNotMatch(trace, /text-\[14px\]\s+text-muted-foreground\s+leading-\[23px\]/);
});

test('display headings use negative tracking/tight leading and optical CJK punctuation centering', () => {
  const startPage = readFileSync(join(APP, 'src/components/StartPage.tsx'), 'utf8');
  assert.match(startPage, /DISPLAY_HEADING/);
  assert.match(startPage, /opticalCenterStyle/);

  const onboarding = readFileSync(join(APP, 'src/components/OnboardingFlow.tsx'), 'utf8');
  assert.match(onboarding, /DISPLAY_HEADING/);
  assert.match(onboarding, /opticalCenterStyle/);

  const pairing = readFileSync(join(APP, 'src/components/PairingView.tsx'), 'utf8');
  assert.match(pairing, /DISPLAY_HEADING/);
  assert.match(pairing, /opticalCenterStyle/);
});

test('number-unit formatters use non-breaking spaces (\\u00a0)', () => {
  const checked = [
    'src/lib/format.ts',
    'src/lib/disk-notice.ts',
    'src/lib/tray-status.ts',
    'src/lib/work-trace.ts',
    'src/lib/secret-card.ts',
    'src/store/web-search.ts',
    'src/components/DiskCleanupSheet.tsx',
    'src/components/MachinesSection.tsx',
  ];
  const brokenSpaceRe = /\$\{[^}]+\} (?:B|KB|MB|GB|TB|ms|tokens)\b/;
  const hits = [];
  for (const rel of checked) {
    const src = readFileSync(join(APP, rel), 'utf8');
    if (brokenSpaceRe.test(src)) {
      hits.push(rel);
    }
  }
  assert.deepEqual(hits, []);
});

test('apps/nsh/AGENTS.md documents the Typography rules', () => {
  const agents = readFileSync(join(APP, 'AGENTS.md'), 'utf8');
  assert.match(agents, /^## Typography$/m);
  assert.match(agents, /typography-tokens\.ts/);
  assert.match(agents, /nsh-typography-gate\.test\.mjs/);
});
