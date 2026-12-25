import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { manual } from '../../site/src/lib/manual.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const docsRoot = join(repoRoot, 'site/src/content/docs');

function walkDocs(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkDocs(full, out);
    else if (entry.name.endsWith('.mdx') || entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function collectRoutes() {
  const routes = new Set(['/', '/zh-cn/']);
  for (const file of walkDocs(docsRoot)) {
    const rel = relative(docsRoot, file).split(sep).join('/');
    const noExt = rel.replace(/\.(mdx|md)$/, '');
    if (noExt === 'index') routes.add('/');
    else if (noExt.endsWith('/index')) routes.add(`/${noExt.slice(0, -6)}/`);
    else routes.add(`/${noExt}/`);
  }
  return routes;
}

function extractLinks(markdown) {
  const links = [];
  for (const match of markdown.matchAll(/\]\((\/[^)\s#?]*)(?:[?#][^)\s]*)?\)/g)) {
    links.push(match[1]);
  }
  for (const match of markdown.matchAll(/href=(?:"|')(\/[^"'#?]*)(?:[?#][^"']*)?(?:"|')/g)) {
    links.push(match[1]);
  }
  return links;
}

test('manual sidebar and homepage entries resolve to existing EN and ZH-CN pages including how-it-works', () => {
  const routes = collectRoutes();
  for (const lang of ['en', 'zh']) {
    const { groups, homeGroups, features, architectureSections, guides } = manual(lang);
    const allGroups = [...groups, ...homeGroups, ...features, ...architectureSections, guides];
    const allHrefs = new Set();
    for (const group of allGroups) {
      for (const entry of group.entries) {
        assert.equal(routes.has(entry.href), true, `missing route for ${lang}: ${entry.href}`);
        allHrefs.add(entry.href);
      }
    }
    const expectedHowItWorks = lang === 'zh' ? '/zh-cn/docs/how-it-works/' : '/docs/how-it-works/';
    assert.equal(
      allHrefs.has(expectedHowItWorks),
      true,
      `manual(${lang}) missing ${expectedHowItWorks}`,
    );
  }
});

test('EN and ZH-CN how-it-works guides cover the full task lifecycle with valid internal links', () => {
  const routes = collectRoutes();
  const checks = [
    {
      path: join(docsRoot, 'docs/how-it-works.mdx'),
      required: ['Coordinator', 'Queued', 'Runner', 'worktree', 'Changes', 'Merge'],
    },
    {
      path: join(docsRoot, 'zh-cn/docs/how-it-works.mdx'),
      required: ['Coordinator', '排队', 'Runner', 'worktree', '改动', '合并'],
    },
  ];
  for (const { path, required } of checks) {
    assert.equal(existsSync(path), true, `missing ${path}`);
    const content = readFileSync(path, 'utf8');
    for (const term of required) {
      assert.ok(content.includes(term), `${path} missing lifecycle term: ${term}`);
    }
    for (const link of extractLinks(content)) {
      const normalized = link.endsWith('/') ? link : `${link}/`;
      assert.equal(routes.has(normalized), true, `${path} has dead internal link: ${link}`);
    }
  }
});

test('EN and ZH-CN core docs avoid retired web SPA phrasing and compare desktop vs standalone server', () => {
  const retiredPatterns = [
    'The web app you open in a browser',
    '你在浏览器里打开的网页应用',
    'builds the web app',
    '构建网页应用',
    'server and web app',
    '服务端和网页应用',
    'managed in the web app',
    '在网页的 **设置',
  ];
  const coreFiles = [
    'docs/intro.mdx',
    'docs/install.mdx',
    'docs/cli.mdx',
    'zh-cn/docs/intro.mdx',
    'zh-cn/docs/install.mdx',
    'zh-cn/docs/cli.mdx',
  ];
  for (const rel of coreFiles) {
    const text = readFileSync(join(docsRoot, rel), 'utf8');
    for (const phrase of retiredPatterns) {
      assert.equal(text.includes(phrase), false, `${rel} still contains retired phrase: ${phrase}`);
    }
  }
  const enInstall = readFileSync(join(docsRoot, 'docs/install.mdx'), 'utf8');
  const zhInstall = readFileSync(join(docsRoot, 'zh-cn/docs/install.mdx'), 'utf8');
  assert.ok(enInstall.includes('Desktop app vs. standalone server'));
  assert.ok(zhInstall.includes('桌面应用与独立服务端的区别'));
});

test('zh-cn guides index links English-only guides with explicit English labels and zero dead links', () => {
  const routes = collectRoutes();
  const zhIndexPath = join(docsRoot, 'zh-cn/guides/index.mdx');
  const content = readFileSync(zhIndexPath, 'utf8');
  assert.ok(
    content.includes('英文原文') || content.includes('English'),
    'zh-cn/guides/index.mdx must explicitly label English-only guides',
  );
  const enOnlySlugs = [
    'claude-code-subscribers',
    'multi-machine-linux-vps-runners',
    'privacy-local-first-developers',
    'git-worktree-isolation-for-coding-agents',
    'backup-and-migrate-cairn-data',
    'keep-linux-runner-online-systemd',
    'runner-offline-after-sleep-or-logout',
    'claude-binary-not-found-on-runner',
  ];
  for (const slug of enOnlySlugs) {
    assert.ok(
      content.includes(`/guides/${slug}/`),
      `zh-cn/guides/index.mdx missing English-only guide link /guides/${slug}/`,
    );
  }
  for (const link of extractLinks(content)) {
    const normalized = link.endsWith('/') ? link : `${link}/`;
    assert.equal(routes.has(normalized), true, `zh-cn/guides/index.mdx has dead link: ${link}`);
  }
});
