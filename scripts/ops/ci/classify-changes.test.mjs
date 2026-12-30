import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  ALLOWED_VITEST_SHARDS,
  classifyChanges,
  collectNativeSharedDeps,
  computeVitestShards,
  resolveBaseRef,
} from './classify-changes.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('computeVitestShards quantizes PR workloads into 1/2/4/6 buckets and locks merge_group to 6', () => {
  const timings = {
    'packages/shared/test/a.test.ts': 4000,
    'packages/shared/test/b.test.ts': 4000,
    'apps/daemon/test/a.test.ts': 130000,
    'apps/daemon/test/b.test.ts': 130000,
    'apps/server/test/a.test.ts': 130000,
    'apps/server/test/b.test.ts': 130000,
    'apps/server/test/c.test.ts': 130000,
    'apps/server/test/d.test.ts': 130000,
  };
  assert.equal(
    computeVitestShards({ scope: 'packages/shared/', eventName: 'pull_request', timings }),
    1,
  );
  assert.equal(
    computeVitestShards({ scope: 'apps/daemon/', eventName: 'pull_request', timings }),
    2,
  );
  assert.equal(
    computeVitestShards({ scope: 'apps/server/', eventName: 'pull_request', timings }),
    4,
  );
  assert.equal(computeVitestShards({ scope: 'all', eventName: 'pull_request', timings }), 6);
  assert.equal(
    computeVitestShards({ scope: 'packages/shared/', eventName: 'merge_group', timings }),
    6,
  );
  for (const scope of ['packages/shared/', 'apps/daemon/', 'apps/server/', 'all']) {
    const count = computeVitestShards({ scope, eventName: 'pull_request', timings });
    assert.ok(ALLOWED_VITEST_SHARDS.includes(count), `unexpected shard count ${count}`);
  }
});

test('computeVitestShards respects critical-path ceiling when a single file dominates', () => {
  const timings = {
    'apps/server/test/slow.test.ts': 200000,
    'apps/server/test/fast1.test.ts': 50000,
    'apps/server/test/fast2.test.ts': 50000,
  };
  assert.equal(
    computeVitestShards({ scope: 'apps/server/', eventName: 'pull_request', timings }),
    2,
  );
});

test('classifyChanges decouples docs/tla/ from ops-tests while preserving tla-tlc', () => {
  const tla = classifyChanges(['docs/tla/runtime/AccountPoolRotation.tla'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(tla['docs-only'], 'false');
  assert.equal(tla['tla-tlc'], 'true');
  assert.equal(tla['ops-tests'], 'false');
  assert.equal(tla['vitest-light'], 'false');
  assert.equal(tla['native-client'], 'false');
});

test('classifyChanges scopes native-client to transitive packages/shared imports', () => {
  const deps = collectNativeSharedDeps(REPO_ROOT);
  assert.ok(deps.size > 50, `expected >50 reachable shared files, got ${deps.size}`);
  assert.equal(deps.has('packages/shared/src/protocol/headers.ts'), true);
  assert.equal(deps.has('packages/shared/src/node/otel.ts'), false);

  const reachable = classifyChanges(['packages/shared/src/protocol/headers.ts'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(reachable['native-client'], 'true');
  assert.equal(reachable['vitest-light'], 'true');

  const nodeOnly = classifyChanges(['packages/shared/src/node/otel.ts'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(nodeOnly['native-client'], 'false');
  assert.equal(nodeOnly['vitest-light'], 'true');

  const deletedShared = classifyChanges(['packages/shared/src/protocol/does-not-exist.ts'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(deletedShared['native-client'], 'true');

  const sharedPkg = classifyChanges(['packages/shared/package.json'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(sharedPkg['native-client'], 'true');
});

test('classifyChanges locks merge_group to vitest-scope=all and 6 shards while scoping PRs dynamically', () => {
  const prDaemon = classifyChanges(['apps/daemon/src/index.ts'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(prDaemon['vitest-light'], 'true');
  assert.equal(prDaemon['vitest-scope'], 'apps/daemon/');
  assert.equal(prDaemon['vitest-shards'], '[1,2]');

  const prServer = classifyChanges(['apps/server/src/index.ts'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(prServer['vitest-light'], 'true');
  assert.equal(prServer['vitest-scope'], 'apps/server/');
  assert.equal(prServer['vitest-shards'], '[1,2,3,4]');

  const prSharedTest = classifyChanges(['packages/shared/test/shell-env.test.ts'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(prSharedTest['vitest-light'], 'true');
  assert.equal(prSharedTest['vitest-scope'], 'packages/shared/');
  assert.equal(prSharedTest['vitest-shards'], '[1]');

  const mgDaemon = classifyChanges(['apps/daemon/src/index.ts'], {
    repoRoot: REPO_ROOT,
    eventName: 'merge_group',
  });
  assert.equal(mgDaemon['vitest-light'], 'true');
  assert.equal(mgDaemon['vitest-scope'], 'all');
  assert.equal(mgDaemon['vitest-shards'], '[1,2,3,4,5,6]');
  assert.equal(mgDaemon.heavy, 'true');
});

test('classifyChanges triggers full verification when classify-changes.mjs itself changes', () => {
  const selfEdit = classifyChanges(['scripts/ops/ci/classify-changes.mjs'], {
    repoRoot: REPO_ROOT,
    eventName: 'pull_request',
  });
  assert.equal(selfEdit['ops-tests'], 'true');
  assert.equal(selfEdit['vitest-light'], 'true');
  assert.equal(selfEdit['native-client'], 'true');
  assert.equal(selfEdit['tla-tlc'], 'true');
  assert.equal(selfEdit['cross-os'], 'true');
  assert.equal(selfEdit['vitest-scope'], 'all');
  assert.equal(selfEdit['vitest-shards'], '[1,2,3,4,5,6]');
});

test('resolveBaseRef uses HEAD^1 for pull_request merge refs and origin/main for merge_group', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-classify-base-'));
  try {
    git(dir, ['init', '-b', 'main']);
    writeFileSync(join(dir, 'base.txt'), 'base\n');
    git(dir, ['add', 'base.txt']);
    git(dir, ['commit', '-m', 'base']);
    const staleBase = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', '-b', 'pr-branch']);
    writeFileSync(join(dir, 'pr.ts'), 'export const x = 1;\n');
    git(dir, ['add', 'pr.ts']);
    git(dir, ['commit', '-m', 'pr']);
    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'main.ts'), 'export const y = 2;\n');
    git(dir, ['add', 'main.ts']);
    git(dir, ['commit', '-m', 'main']);
    const newerMain = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['merge', '--no-ff', 'pr-branch', '-m', 'merge']);
    assert.equal(
      resolveBaseRef({ eventName: 'pull_request', eventBase: staleBase, cwd: dir }),
      newerMain,
    );
    assert.equal(
      resolveBaseRef({ eventName: 'merge_group', eventBase: staleBase, cwd: dir }),
      staleBase,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
