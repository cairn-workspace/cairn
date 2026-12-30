import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const ALLOWED_SIZES = new Set([10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 28, 32, 34, 38, 42]);
const FRACTIONAL_RE = /\b(?:text|leading)-\[\d+\.\d+px\]/g;
const SIZE_RE = /\btext-\[(\d+)px\]/g;
const DISPLAY_TAG_RE = /<Text\b[^>]*>/g;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || entry.name === 'target') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : [];
  });
}

function findFractionalSizes(source) {
  return [...source.matchAll(FRACTIONAL_RE)].map((match) => match[0]);
}

function findOffScaleSizes(source) {
  return [...source.matchAll(SIZE_RE)]
    .map((match) => Number(match[1]))
    .filter((size) => !ALLOWED_SIZES.has(size));
}

function findUntrackedDisplayText(source) {
  const hits = [];
  for (const match of source.matchAll(DISPLAY_TAG_RE)) {
    const tag = match[0];
    const sizes = [...tag.matchAll(SIZE_RE)].map((m) => Number(m[1]));
    if (!sizes.some((size) => size >= 20)) continue;
    if (/\bTYPE\.|\btracking-|\bletterSpacing\b/.test(tag)) continue;
    hits.push(tag);
  }
  return hits;
}

test('apps/nsh uses integer type sizes from the declared scale without half-pixel drift', () => {
  const files = sources(join(APP, 'src'));
  assert.ok(files.length > 20);
  const fractional = files
    .map((path) => [relative(APP, path), findFractionalSizes(readFileSync(path, 'utf8'))])
    .filter(([, hits]) => hits.length > 0);
  assert.deepEqual(fractional, []);

  const offScale = files
    .map((path) => [relative(APP, path), findOffScaleSizes(readFileSync(path, 'utf8'))])
    .filter(([, hits]) => hits.length > 0);
  assert.deepEqual(offScale, []);
});

test('large display Text elements pair size with TYPE tokens or explicit tracking', () => {
  const roots = [join(APP, 'src/features'), join(APP, 'src/ui')];
  const offenders = roots
    .flatMap((dir) => sources(dir))
    .map((path) => [relative(APP, path), findUntrackedDisplayText(readFileSync(path, 'utf8'))])
    .filter(([, hits]) => hits.length > 0);
  assert.deepEqual(offenders, []);
});

test('reading measure, work trace hierarchy, and markdown typography come from shared tokens', () => {
  const pane = readFileSync(join(APP, 'src/features/conversation/ConversationPane.tsx'), 'utf8');
  assert.match(pane, /from "\.\.\/\.\.\/ui\/typography-tokens"/);
  assert.match(pane, /MEASURE\.conversation/);
  assert.doesNotMatch(pane, /max-w-\[(?:880|820)px\]/);

  const trace = readFileSync(join(APP, 'src/features/conversation/WorkTrace.tsx'), 'utf8');
  assert.match(trace, /from "\.\.\/\.\.\/ui\/typography-tokens"/);
  assert.match(trace, /MEASURE\.workTrace/);
  assert.match(trace, /TYPE\.trace/);

  const replyUi = readFileSync(join(APP, 'src/features/conversation/ReplyUi.tsx'), 'utf8');
  assert.match(replyUi, /\bREADING\b/);
  assert.doesNotMatch(replyUi, /\bconst WORDS =/);

  const markdown = readFileSync(join(APP, 'src/ui/reply-markdown-styles.ts'), 'utf8');
  for (const key of [
    'heading1:',
    'heading2:',
    'heading3:',
    'heading4:',
    'code:',
    'codeBlockCode:',
  ]) {
    assert.ok(markdown.includes(key), `missing ${key} in reply-markdown-styles.ts`);
  }
});

test('typography detectors catch violations and allow token-aligned text', () => {
  assert.deepEqual(findFractionalSizes('class="text-[13.5px] leading-[18.5px]"'), [
    'text-[13.5px]',
    'leading-[18.5px]',
  ]);
  assert.deepEqual(findOffScaleSizes('class="text-[19px] text-[15px]"'), [19]);
  assert.equal(
    findUntrackedDisplayText('<Text class="text-[28px] font-semibold">Hi</Text>').length,
    1,
  );
  assert.deepEqual(findUntrackedDisplayText('<Text class={TYPE.pageTitle}>Hi</Text>'), []);
  assert.deepEqual(
    findUntrackedDisplayText('<Text class="text-[28px] tracking-[-0.025em]">Hi</Text>'),
    [],
  );
  assert.deepEqual(findFractionalSizes('class="text-[15px] leading-[24px]"'), []);
  assert.deepEqual(findOffScaleSizes('class="text-[11px] text-[15px] text-[28px]"'), []);
});
