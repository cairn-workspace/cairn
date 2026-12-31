import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  classifyChanges,
  computeVitestShardCount,
  isNshSharedPath,
  loadTimingsMap,
  MAX_VITEST_LIGHT_SHARDS,
} from './classify-changes.mjs';

const ROOT = resolve(import.meta.dirname, '../../..');
const TIMINGS = loadTimingsMap(join(ROOT, 'scripts/testing/vitest-light-timings.json'));

test('isNshSharedPath excludes node, roles, and test subtrees while failing closed on unknown paths', () => {
  assert.equal(isNshSharedPath('packages/shared/src/node/local-api-command.ts'), false);
  assert.equal(isNshSharedPath('packages/shared/src/roles/worker.ts'), false);
  assert.equal(isNshSharedPath('packages/shared/test/snapshot.test.ts'), false);

  assert.equal(isNshSharedPath('packages/shared/src/protocol/headers.ts'), true);
  assert.equal(isNshSharedPath('packages/shared/src/models/catalog.ts'), true);
  assert.equal(isNshSharedPath('packages/shared/src/tools/mentions.ts'), true);
  assert.equal(isNshSharedPath('packages/shared/src/i18n/ui-text.ts'), true);
  assert.equal(isNshSharedPath('packages/shared/src/ui-tokens/brand.ts'), true);
  assert.equal(isNshSharedPath('packages/shared/src/contracts/work-policy.ts'), true);
  assert.equal(isNshSharedPath('packages/shared/src/prompts/task.md'), true);
  assert.equal(isNshSharedPath('packages/shared/src/index.ts'), true);
  assert.equal(isNshSharedPath('packages/shared/package.json'), true);
  assert.equal(isNshSharedPath('packages/shared/src/future-dir/foo.ts'), true);
});

test('computeVitestShardCount aligns PR shards to critical path and locks merge_group to max', () => {
  assert.equal(
    computeVitestShardCount({
      scope: 'packages/shared/',
      eventName: 'pull_request',
      vitestLight: true,
      timings: TIMINGS,
    }),
    1,
  );
  assert.equal(
    computeVitestShardCount({
      scope: 'packages/oar-runtime/',
      eventName: 'pull_request',
      vitestLight: true,
      timings: TIMINGS,
    }),
    1,
  );
  assert.equal(
    computeVitestShardCount({
      scope: 'apps/daemon/',
      eventName: 'pull_request',
      vitestLight: true,
      timings: TIMINGS,
    }),
    2,
  );
  assert.equal(
    computeVitestShardCount({
      scope: 'apps/server/',
      eventName: 'pull_request',
      vitestLight: true,
      timings: TIMINGS,
    }),
    4,
  );
  assert.equal(
    computeVitestShardCount({
      scope: 'all',
      eventName: 'pull_request',
      vitestLight: true,
      timings: TIMINGS,
    }),
    MAX_VITEST_LIGHT_SHARDS,
  );
  assert.equal(
    computeVitestShardCount({
      scope: 'apps/daemon/',
      eventName: 'merge_group',
      vitestLight: true,
      timings: TIMINGS,
    }),
    MAX_VITEST_LIGHT_SHARDS,
  );
  assert.equal(
    computeVitestShardCount({
      scope: 'infra/workers/',
      eventName: 'pull_request',
      vitestLight: true,
      timings: {},
    }),
    MAX_VITEST_LIGHT_SHARDS,
  );
});

test('classifyChanges decouples docs/tla from ops-tests while keeping tla-tlc active', () => {
  const res = classifyChanges({
    changedFiles: ['docs/tla/runtime/AccountSwitchHandoffCompaction.tla'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(res['docs-only'], 'false');
  assert.equal(res['has-code'], 'false');
  assert.equal(res['tla-tlc'], 'true');
  assert.equal(res['ops-tests'], 'false');
  assert.equal(res['vitest-light'], 'false');
  assert.equal(res['native-client'], 'false');
  assert.equal(res['cross-os'], 'false');
});

test('classifyChanges scopes shared/node and shared/test cleanly without leaking merge_group', () => {
  const sharedNode = classifyChanges({
    changedFiles: ['packages/shared/src/node/local-api-command.ts'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(sharedNode['native-client'], 'false');
  assert.equal(sharedNode['vitest-light'], 'true');
  assert.equal(sharedNode['vitest-scope'], 'all');
  assert.equal(sharedNode['vitest-shards'], '[1,2,3,4,5,6]');
  assert.equal(sharedNode['pr-integration'], 'true');

  const sharedTest = classifyChanges({
    changedFiles: ['packages/shared/test/local-api-command.test.ts'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(sharedTest['native-client'], 'false');
  assert.equal(sharedTest['vitest-light'], 'true');
  assert.equal(sharedTest['vitest-scope'], 'packages/shared/');
  assert.equal(sharedTest['vitest-shards'], '[1]');
  assert.equal(sharedTest['vitest-shard-count'], '1');
  assert.equal(sharedTest['pr-integration'], 'false');

  const sharedShellEnvTest = classifyChanges({
    changedFiles: ['packages/shared/test/shell-env.test.ts'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(sharedShellEnvTest['macos-cross-os'], 'true');
  assert.equal(sharedShellEnvTest['cross-os'], 'true');

  const daemonOnly = classifyChanges({
    changedFiles: ['apps/daemon/test/cli-worker-tools.test.ts'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(daemonOnly['vitest-scope'], 'apps/daemon/');
  assert.equal(daemonOnly['vitest-shards'], '[1,2]');
  assert.equal(daemonOnly['vitest-shard-count'], '2');

  const mergeGroupDaemon = classifyChanges({
    changedFiles: ['apps/daemon/test/cli-worker-tools.test.ts'],
    eventName: 'merge_group',
    timings: TIMINGS,
  });
  assert.equal(mergeGroupDaemon['vitest-scope'], 'all');
  assert.equal(mergeGroupDaemon['vitest-shards'], '[1,2,3,4,5,6]');
  assert.equal(mergeGroupDaemon.heavy, 'true');

  const sharedProtocol = classifyChanges({
    changedFiles: ['packages/shared/src/protocol/headers.ts'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(sharedProtocol['native-client'], 'true');
  assert.equal(sharedProtocol['vitest-scope'], 'all');
});

test('classify-changes CLI emits GITHUB_OUTPUT compatible key=value lines', () => {
  const stdout = execFileSync(
    process.execPath,
    [
      join(ROOT, 'scripts/ops/ci/classify-changes.mjs'),
      '--event',
      'pull_request',
      '--draft',
      'false',
      '--base-sha',
      'deadbeef',
      '--timings',
      join(ROOT, 'scripts/testing/vitest-light-timings.json'),
      '--changed-env',
      'TEST_CHANGED',
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, TEST_CHANGED: 'apps/server/src/index.ts\n' },
    },
  );
  assert.match(stdout, /^vitest-scope=apps\/server\/$/m);
  assert.match(stdout, /^vitest-shards=\[1,2,3,4\]$/m);
  assert.match(stdout, /^vitest-shard-count=4$/m);
  assert.match(stdout, /^native-client=false$/m);
});

test('classifyChanges runs vitest-integration on pull_request and merge_group for site/ code changes', () => {
  const siteHomePr = classifyChanges({
    changedFiles: ['site/src/components/Home.astro'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(siteHomePr['has-code'], 'true');
  assert.equal(siteHomePr['needs-integration'], 'true');
  assert.equal(siteHomePr['pr-integration'], 'true');
  assert.equal(siteHomePr['vitest-light'], 'false');
  assert.equal(siteHomePr['native-client'], 'false');

  const siteHeaderMg = classifyChanges({
    changedFiles: ['site/src/components/SiteHeader.astro'],
    eventName: 'merge_group',
    timings: TIMINGS,
  });
  assert.equal(siteHeaderMg['has-code'], 'true');
  assert.equal(siteHeaderMg.heavy, 'true');
  assert.equal(siteHeaderMg['needs-integration'], 'true');
  assert.equal(siteHeaderMg['pr-integration'], 'true');

  const siteDraftPr = classifyChanges({
    changedFiles: ['site/src/components/Home.astro'],
    eventName: 'pull_request',
    isDraft: true,
    timings: TIMINGS,
  });
  assert.equal(siteDraftPr['pr-integration'], 'false');

  const siteDocsOnly = classifyChanges({
    changedFiles: ['site/AGENTS.md'],
    eventName: 'pull_request',
    timings: TIMINGS,
  });
  assert.equal(siteDocsOnly['has-code'], 'false');
  assert.equal(siteDocsOnly['docs-only'], 'true');
  assert.equal(siteDocsOnly['needs-integration'], 'false');
  assert.equal(siteDocsOnly['pr-integration'], 'false');
});
