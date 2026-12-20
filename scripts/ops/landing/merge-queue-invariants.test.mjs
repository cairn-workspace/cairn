import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLL_SECONDS, isTransientGitNetworkError } from './push-queue.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

test('safety invariant: merge-gate-paths protects CI workflows, ops scripts, and eval suites', () => {
  const gatePaths = JSON.parse(read('packages/shared/merge-gate-paths.json'));
  assert.ok(gatePaths.protected.includes('.github/**'));
  assert.ok(gatePaths.protected.includes('**/scripts/**'));
  assert.ok(gatePaths.humanQueue.releaseAndControlPlane.includes('scripts/ops/**'));
  assert.ok(gatePaths.humanQueue.evalConfig.includes('eval/**'));
});

test('safety invariant: ci runs on main and preflight pushes only, never reuses a verdict, and keeps its own gates', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /push:\s*\n\s*branches: \['preflight\/\*\*'\]/);
  assert.match(ci, /merge_group:/);
  assert.match(ci, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
  assert.doesNotMatch(ci, /reused-sha|ci-reuse-verified|queue\/try|enqueue\//);
  assert.match(ci, /scripts\/ops\/landing\/merge-queue-invariants\.test\.mjs/);
  assert.doesNotMatch(ci, /main-guard/);
});

test('safety invariant: push-queue lands only a green or patch-equivalent head, through a merge-queue pull request, never by pushing main or by force', () => {
  const pushQueue = read('scripts/ops/landing/push-queue.mjs');
  assert.match(pushQueue, /resolveRebaseOnlyEvidence/);
  assert.match(pushQueue, /isCleanRebaseOf/);
  assert.match(pushQueue, /'pr',\s*'merge'[\s\S]*'--auto',\s*'--squash'/);
  assert.match(pushQueue, /landThroughMergeQueue\(\{/);
  assert.doesNotMatch(pushQueue, /refs\/heads\/main|--force|pushToMain/);
  assert.doesNotMatch(pushQueue, /enqueue\/|queue\/try|promote\.yml/);
});

test('safety invariant: push-queue refuses commits that change no files, and preflight reruns instead of pushing the same SHA', () => {
  const pushQueue = read('scripts/ops/landing/push-queue.mjs');
  assert.match(pushQueue, /emptyCommitsAhead\(\)/);
  assert.ok(
    pushQueue.indexOf('emptyCommitsAhead()') <
      pushQueue.indexOf("spawnSync('git', ['rebase', 'origin/main']"),
  );
  assert.match(read('scripts/ops/landing/preflight.mjs'), /rerun-failed-jobs/);
});

test('safety invariant: push-queue runs the whole-repo gates on a rebased head before marking it green by reuse', () => {
  const pushQueue = read('scripts/ops/landing/push-queue.mjs');
  const gates = pushQueue.indexOf('runWholeRepoGates({');
  assert.ok(gates > 0);
  assert.ok(gates < pushQueue.indexOf('markReusedGreen({ repo, sha: head'));
  assert.match(pushQueue, /OPS_LANDING_GATE/);
  assert.doesNotMatch(read('scripts/ops/landing/preflight.mjs'), /refuseIfOpsScriptsStale/);
  assert.doesNotMatch(pushQueue, /refuseIfOpsScriptsStale/);
});

test('safety invariant: preflight and push-queue linearize merge commits before judging or landing a head', () => {
  const pushQueue = read('scripts/ops/landing/push-queue.mjs');
  const preflight = read('scripts/ops/landing/preflight.mjs');
  const loop = pushQueue.slice(pushQueue.indexOf('fetchMain();\n    if (!linearizeOntoUpstream'));
  assert.ok(loop.indexOf('linearizeOntoUpstream') < loop.indexOf('stampUnownedCommits'));
  assert.ok(loop.indexOf('stampUnownedCommits') < loop.indexOf('checkRunsOf(head)'));
  assert.match(preflight, /linearizeOntoUpstream\(\{ prefix: '\[preflight\]' \}\)/);
  assert.ok(
    preflight.indexOf('linearizeOntoUpstream({') < preflight.indexOf('repairMigrations({ cwd'),
  );
});

test('safety invariant: the merge-queue ci run is the only tested-SHA gate; a push to main starts no ci run', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /branches: \[main/);
  assert.match(ci, /heavy: \$\{\{ steps\.classify\.outputs\.heavy \}\}/);
  assert.match(ci, /EVENT_NAME" = pull_request/);
  const evidence = read('scripts/ops/landing/github-ci-evidence.mjs');
  assert.match(evidence, /event: 'merge_group'/);
  assert.doesNotMatch(evidence, /event: 'push'/);
  const gate = read('scripts/ops/release/release-gate.mjs');
  assert.match(gate, /event=merge_group/);
  assert.doesNotMatch(gate, /event=push/);
  assert.equal(existsSync(join(ROOT, '.github/workflows/main-guard.yml')), false);
});

test('safety invariant: no ci job can fail while the required aggregate check stays green', () => {
  const jobs = new Map(
    read('.github/workflows/ci.yml')
      .split('\njobs:\n')[1]
      .split(/^(?= {2}[\w-]+:$)/m)
      .map((block) => [/^ {2}([\w-]+):$/m.exec(block)?.[1], block])
      .filter(([name]) => name),
  );
  const covered = new Set();
  const cover = (name) => {
    if (covered.has(name)) return;
    covered.add(name);
    const needs = /^ {4}needs: (?:\[([^\]]+)\]|([\w-]+))$/m.exec(jobs.get(name));
    for (const dependency of (needs?.[1] ?? needs?.[2] ?? '').split(',')) {
      const trimmed = dependency.trim();
      if (!trimmed) continue;
      const aggregated = new RegExp(`needs\\.${trimmed}\\.result`).test(jobs.get(name));
      if (aggregated) cover(trimmed);
    }
  };
  for (const required of ['check']) cover(required);
  assert.deepEqual(
    [...jobs.keys()].filter((name) => !covered.has(name)),
    [],
  );
});

test('efficiency invariant: poll cadence, shard cap, and poll resilience stay bounded', () => {
  assert.ok(
    DEFAULT_POLL_SECONDS >= 5 && DEFAULT_POLL_SECONDS <= 20,
    `DEFAULT_POLL_SECONDS=${DEFAULT_POLL_SECONDS} out of [5, 20]`,
  );
  assert.equal(
    isTransientGitNetworkError(new Error('LibreSSL SSL_connect: SSL_ERROR_SYSCALL')),
    true,
  );

  const ci = read('.github/workflows/ci.yml');
  for (const [jobName, maxShards] of [
    ['vitest-integration', 2],
    ['vitest-light', 5],
  ]) {
    const jobBlock = ci.split(`\n  ${jobName}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
    const shardMatch = /shard:\s*\[([^\]]+)\]/.exec(jobBlock);
    assert.ok(shardMatch, `${jobName} defines a shard matrix`);
    const shards = shardMatch[1]
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    assert.ok(
      shards.length >= 1 && shards.length <= maxShards,
      `${jobName} shards=${shards.length} > ${maxShards}`,
    );
  }
  const vitestLightBlock = ci.split('\n  vitest-light:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.doesNotMatch(
    vitestLightBlock,
    /apt-get install[^\n]*(?:fish|zsh)/,
    'vitest-light does not waste runner time installing unused fish/zsh packages',
  );
  const browserBlock = ci.split('\n  browser-tests:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    browserBlock,
    /fetch-depth:\s*\$\{\{[^}]*affected[^}]*&&\s*1\s*\|\|\s*0\s*\}\}/,
    'browser-tests only fetches full git history for affected-e2e diffs, keeping journeys and full shards shallow',
  );
  assert.match(ci, /^ {2}browser-tests:$/m);
  assert.match(ci, /entry: \$\{\{ fromJSON\(needs\.changes\.outputs\.browser-matrix\) \}\}/);
  assert.match(ci, /range\(1, 5\)/, 'full browser verification stays capped at four e2e shards');
  assert.doesNotMatch(ci, /^ {2}e2e(?:-affected)?:$/m);
  assert.match(ci, /pack-smoke:\n[\s\S]*if: needs\.changes\.outputs\.heavy == 'true'/);
  assert.match(ci, /browser-tests:\n[\s\S]*if: needs\.changes\.outputs\.heavy == 'true'/);
});

test('merge invariant: a non-draft pull request gets verify-core and vitest-light only, while merge_group runs full four-shard web e2e', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(
    ci,
    /pull_request:\n\s+types:\s*\[opened, synchronize, reopened, ready_for_review\]/,
  );
  assert.match(
    ci,
    /if \[ "\$EVENT_NAME" != "pull_request" \] && \[ "\$has_code" = "true" \]; then\n\s+heavy=true\n\s+e2e_tier=full/,
  );
  for (const job of ['ops-tests', 'vitest-integration', 'browser-tests', 'pack-smoke']) {
    const block = ci.split(`\n  ${job}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
    assert.match(block, /if: needs\.changes\.outputs\.(heavy == 'true'|ops-tests == 'true')/, job);
  }
  const checkBlock = ci.split('\n  check:')[1] ?? '';
  assert.match(checkBlock, /pull_request\/true\/false\/\*/);
  assert.match(checkBlock, /merge_group\/true\/\*\/full/);
  assert.match(checkBlock, /pull request: verify-core \+ vitest-light only/);
  assert.match(checkBlock, /\[ "\$result" = skipped \]/);
  const lightBlock = ci.split('\n  vitest-light:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(lightBlock, /if: needs\.changes\.outputs\.has-code != 'false'/);
});

test('governance invariant: AGENTS.md points landing edits at the invariant test', () => {
  const agents = read('AGENTS.md');
  assert.match(agents, /scripts\/ops\/landing\/merge-queue-invariants\.test\.mjs/);
});

test('simplicity invariant: ci has no retry-state machine or ritual gate job', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /failed-only|ci-failed-only/);
  assert.doesNotMatch(ci, /^ {2}gates:$/m);
  assert.doesNotMatch(ci, /plan-gate|doc-refs-gate|feature-map|regression-inversion/);
});

test('security invariant: self-hosted or tw-dev runner routing only executes on push events, never pull_request', () => {
  const ci = read('.github/workflows/ci.yml');
  for (const line of ci.split('\n')) {
    if (!/^\s*runs-on:/.test(line)) continue;
    if (/tw-dev|self-hosted/i.test(line)) {
      assert.match(line, /github\.event_name == 'push'/);
    }
  }
});
