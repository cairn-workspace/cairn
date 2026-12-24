import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { renderSiteArchitectureDoc } from '../docs/sync-site-architecture.mjs';
import { validateDocsRepo } from './docs-path-gate.mjs';

function write(root, relPath, content) {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cairn-docs-path-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canonical = [
    '# 01. Overview',
    '',
    'See `apps/server/src/index.ts` for startup.',
    '',
    '```mermaid',
    'flowchart LR',
    '  A["Server"] --> B["Runner"]',
    '```',
    '',
  ].join('\n');
  write(root, 'apps/server/src/index.ts', 'export {};\n');
  write(root, 'ARCHITECTURE.md', '# Arch\n\nUses `apps/server/src/index.ts`.\n');
  write(root, 'CONTRIBUTING.md', 'https://github.com/cairn-workspace/cairn\n');
  write(root, 'SECURITY.md', 'https://github.com/cairn-workspace/cairn\n');
  write(root, 'docs/README.md', '- `architecture/01-overview.md`\n');
  write(root, 'docs/architecture/01-overview.md', canonical);
  write(
    root,
    'site/src/content/docs/docs/architecture/01-overview.md',
    renderSiteArchitectureDoc(canonical, 'architecture'),
  );
  write(
    root,
    'site/src/content/docs/zh-cn/docs/architecture/01-overview.md',
    '---\ntitle: "01. 总览"\ndescription: "总览"\n---\n\n参见 `apps/server/src/index.ts`。\n',
  );
  write(root, 'site/src/lib/manual.mjs', "const x = 'docs/architecture/01-overview';\n");
  return root;
}

test('passes when paths, URLs, parity, sync, and Mermaid diagrams are valid', async (t) => {
  const root = makeFixture(t);
  const res = await validateDocsRepo({ repoRoot: root });
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.equal(res.checkedDiagrams, 2);
});

test('fails on nonexistent backticked repo path', async (t) => {
  const root = makeFixture(t);
  write(root, 'docs/ops/backup.md', 'Managed by `apps/server/src/services/backup-service.ts`.\n');
  const res = await validateDocsRepo({ repoRoot: root });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('apps/server/src/services/backup-service.ts')));
});

test('fails on retired github.com/xiechimon/cairn URL', async (t) => {
  const root = makeFixture(t);
  write(root, 'CONTRIBUTING.md', 'Clone https://github.com/xiechimon/cairn.git\n');
  const res = await validateDocsRepo({ repoRoot: root });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('github.com/xiechimon/cairn')));
});

test('fails on missing zh-cn parity page', async (t) => {
  const root = makeFixture(t);
  rmSync(join(root, 'site/src/content/docs/zh-cn/docs/architecture/01-overview.md'));
  const res = await validateDocsRepo({ repoRoot: root });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('missing Simplified Chinese site page')));
});

test('fails on drifted English site page vs docs/ source', async (t) => {
  const root = makeFixture(t);
  write(
    root,
    'site/src/content/docs/docs/architecture/01-overview.md',
    '---\ntitle: "01. Overview"\ndescription: "drift"\n---\n\nStale body.\n',
  );
  const res = await validateDocsRepo({ repoRoot: root });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('out of sync')));
});

test('fails on invalid Mermaid syntax', async (t) => {
  const root = makeFixture(t);
  const bad = [
    '# 01. Overview',
    '',
    'See `apps/server/src/index.ts`.',
    '',
    '```mermaid',
    'not-a-valid-diagram %%% !!!',
    '```',
    '',
  ].join('\n');
  write(root, 'docs/architecture/01-overview.md', bad);
  write(
    root,
    'site/src/content/docs/docs/architecture/01-overview.md',
    renderSiteArchitectureDoc(bad, 'architecture'),
  );
  const res = await validateDocsRepo({ repoRoot: root });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('failed to render')));
});
