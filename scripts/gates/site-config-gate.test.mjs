import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '../..');
const config = JSON.parse(
  readFileSync(join(repoRoot, 'packages/shared/src/ui-tokens/site-config.json'), 'utf8'),
);

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.astro') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.(?:astro|css|html|js|json|md|mdx|mjs|ts|tsx|txt|yml|yaml)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('site-config.json is self-consistent with no trailing slashes', () => {
  assert.equal(config.siteUrl, `https://${config.siteHost}`);
  assert.equal(config.signalUrl, `wss://${config.signalHost}`);
  assert.equal(config.signalHost.endsWith(`.${config.siteHost}`), true);
  assert.equal(config.relayUrl, `wss://${config.relayHost}/v1`);
  assert.equal(config.relayHost.endsWith(`.${config.siteHost}`), true);
  assert.equal(config.relayUrl.endsWith('/'), false);
  assert.equal(config.feedbackEndpoint, `https://${config.feedbackHost}/submit`);
  assert.equal(config.feedbackHost.endsWith(`.${config.siteHost}`), true);
  assert.equal(config.githubRepoSlug, `${config.githubOwner}/${config.githubRepo}`);
  assert.equal(config.githubRepoUrl, `https://github.com/${config.githubRepoSlug}`);
  assert.equal(config.siteUrl.endsWith('/'), false);
  assert.equal(config.signalUrl.endsWith('/'), false);
  assert.equal(config.githubRepoUrl.endsWith('/'), false);
  assert.match(config.cloudflareAnalyticsToken, /^[0-9a-f]{32}$/);
  assert.match(config.cloudflarePagesProject, /^[a-z0-9-]+$/);
  assert.match(config.indexNowKey, /^[a-z0-9-]+$/);
});

test('site outputs, READMEs, workers, and deploy workflow stay aligned with site-config.json', () => {
  const robots = readFileSync(join(repoRoot, 'site/public/robots.txt'), 'utf8');
  assert.ok(robots.includes(`Sitemap: ${config.siteUrl}/sitemap-index.xml`));

  const llms = readFileSync(join(repoRoot, 'site/public/llms.txt'), 'utf8');
  assert.ok(llms.includes(`${config.siteUrl}/docs/intro/`));
  assert.ok(llms.includes(config.githubRepoUrl));

  const indexNowPath = join(repoRoot, `site/public/${config.indexNowKey}.txt`);
  assert.equal(existsSync(indexNowPath), true, `missing ${indexNowPath}`);
  assert.equal(readFileSync(indexNowPath, 'utf8').trim(), config.indexNowKey);

  for (const readme of ['README.md', 'README.zh.md']) {
    const content = readFileSync(join(repoRoot, readme), 'utf8');
    assert.ok(content.includes(config.siteUrl), `${readme} missing ${config.siteUrl}`);
    assert.ok(content.includes(config.githubRepoUrl), `${readme} missing ${config.githubRepoUrl}`);
  }

  const wrangler = readFileSync(
    join(repoRoot, 'infra/workers/feedback-relay/wrangler.toml'),
    'utf8',
  );
  assert.ok(wrangler.includes(`pattern = "${config.feedbackHost}"`));
  assert.ok(wrangler.includes(`GITHUB_REPO = "${config.githubRepoSlug}"`));

  const relayWrangler = readFileSync(
    join(repoRoot, 'infra/workers/relay-worker/wrangler.production.toml'),
    'utf8',
  );
  assert.ok(relayWrangler.includes(`pattern = "${config.relayHost}"`));

  const workflow = readFileSync(join(repoRoot, '.github/workflows/site-deploy.yml'), 'utf8');
  assert.ok(workflow.includes(`--project-name ${config.cloudflarePagesProject}`));
  assert.equal(workflow.includes('vercel@latest'), false);
  assert.equal(existsSync(join(repoRoot, 'site/vercel.json')), false);
});

test('retired site domain and old github repo URLs are absent from active surfaces', () => {
  const retiredDomain = `${'xmo' + 'n'}.me`;
  const retiredTargets = [
    ...walkFiles(join(repoRoot, 'site')),
    ...walkFiles(join(repoRoot, 'apps')),
    ...walkFiles(join(repoRoot, 'packages')),
    ...walkFiles(join(repoRoot, 'docs')),
    ...walkFiles(join(repoRoot, 'infra')),
    ...walkFiles(join(repoRoot, 'scripts/geo')),
    join(repoRoot, 'README.md'),
    join(repoRoot, 'README.zh.md'),
    join(repoRoot, 'integration/test/site-search.test.ts'),
  ];
  for (const file of retiredTargets) {
    const text = readFileSync(file, 'utf8');
    assert.equal(
      text.includes(retiredDomain),
      false,
      `${file} still references retired ${retiredDomain}`,
    );
  }

  const oldRepoTargets = [
    ...walkFiles(join(repoRoot, 'site/src')),
    join(repoRoot, 'site/astro.config.mjs'),
    join(repoRoot, 'README.md'),
    join(repoRoot, 'README.zh.md'),
    join(repoRoot, '.github/ISSUE_TEMPLATE/config.yml'),
  ];
  for (const file of oldRepoTargets) {
    const text = readFileSync(file, 'utf8');
    assert.equal(
      text.includes('github.com/xiechimon/cairn'),
      false,
      `${file} still references retired github.com/xiechimon/cairn`,
    );
  }
});
