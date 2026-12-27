import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const SITE_ROOT = resolve(import.meta.dirname, '../..');

function parseIntro(relPath) {
  const raw = readFileSync(join(SITE_ROOT, relPath), 'utf8');
  const [, frontmatter, body] = raw.split('---\n');
  const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1] ?? '';
  const withoutImports = body.replace(/^import .+$/gm, '').trim();
  const blocks = withoutImports.split(/\n\n+/);
  const firstParagraph = blocks[0] ?? '';
  const bulletBlock = blocks[1] ?? '';
  const bullets = bulletBlock.split('\n').filter((line) => line.startsWith('- '));
  return { raw, description, firstParagraph, bullets };
}

test('English intro leads with one assistant for all your agents rather than memory or internal jargon', () => {
  const { raw, description, firstParagraph, bullets } = parseIntro('src/content/docs/docs/intro.mdx');
  assert.match(description, /one .*assistant.*all your agents/i);
  assert.doesNotMatch(description, /agent harness|Coordinator|thread/i);
  assert.match(firstParagraph, /one .*assistant.*all your agents/i);
  assert.doesNotMatch(firstParagraph, /agent harness|Coordinator|thread/i);
  assert.equal(bullets.length, 4);
  assert.match(bullets[0], /one assistant.*all your agents/i);
  assert.match(bullets[1], /subscriptions.*computers/i);
  assert.match(bullets[2], /irreversible/i);
  assert.match(bullets[3], /memory/i);
  assert.match(raw, /## The three pieces[\s\S]*Coordinator[\s\S]*Runner[\s\S]*thread/i);
});

test('Chinese intro leads with one assistant for all your agents rather than memory or internal jargon', () => {
  const { raw, description, firstParagraph, bullets } = parseIntro('src/content/docs/zh-cn/docs/intro.mdx');
  assert.match(description, /一个.*助手.*所有.*agents/i);
  assert.doesNotMatch(description, /agent harness|Coordinator|thread/i);
  assert.match(firstParagraph, /一个.*助手.*所有.*agents/i);
  assert.doesNotMatch(firstParagraph, /agent harness|Coordinator|thread/i);
  assert.equal(bullets.length, 4);
  assert.match(bullets[0], /一个助手.*所有.*agents/i);
  assert.match(bullets[1], /订阅.*电脑/);
  assert.match(bullets[2], /撤不回/);
  assert.match(bullets[3], /记忆/);
  assert.match(raw, /## 三个组成部分[\s\S]*Coordinator[\s\S]*Runner[\s\S]*thread/i);
});
