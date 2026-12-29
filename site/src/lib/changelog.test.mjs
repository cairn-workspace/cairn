import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AGENTS, COMMUNITY_AGENTS, renderAgents, renderCommunity } from './agents.mjs';

const releases = (file) =>
  readFileSync(new URL(`../content/docs/${file}`, import.meta.url), 'utf8')
    .split('<Release ')
    .slice(1)
    .map((text) => ({
      date: text.match(/date="(\d{4}-\d{2}-\d{2})"/)?.[1],
      headings: text.match(/^##+ /gm)?.length,
      points: text.match(/^- /gm)?.length,
    }));

test('both languages tell the same releases, newest first', () => {
  const english = releases('changelog.mdx');
  assert.ok(english.length > 0);
  assert.deepEqual(releases('zh-cn/changelog.mdx'), english);
  const dates = english.map(({ date }) => date);
  assert.deepEqual(dates, [...new Set(dates)].sort().reverse());
});

test('every agent on the homepage opens its own website', () => {
  const page = renderAgents() + renderCommunity(true);
  const links = [...page.matchAll(/<a href="(https:\/\/[^"]+)" target="_blank" rel="noopener">/g)];
  const all = [...AGENTS, ...COMMUNITY_AGENTS];
  assert.deepEqual(links.map(([, href]) => href), all.map(({ site }) => site));
  assert.equal(new Set(all.map(({ site }) => site)).size, all.length);
});

test('both changelogs separate current channel links from dated notes and share a product screenshot', () => {
  for (const dir of ['', 'zh-cn/']) {
    const page = readFileSync(new URL(`../content/docs/${dir}changelog.mdx`, import.meta.url), 'utf8');
    assert.ok(page.split('<Release date=')[0].includes('<ReleaseChannels'));
    assert.equal(page.match(/<ReleasePreview/g)?.length, 1);
  }
});
