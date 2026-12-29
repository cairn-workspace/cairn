import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLL_SECONDS, isTransientGitNetworkError } from './land.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

test('safety invariant: merge-gate-paths protects CI workflows, ops scripts, and eval suites', () => {
  const gatePaths = JSON.parse(read('packages/shared/merge-gate-paths.json'));
  assert.ok(gatePaths.protected.includes('.github/**'));
  assert.ok(gatePaths.protected.includes('**/scripts/**'));
  assert.ok(gatePaths.humanQueue.releaseAndControlPlane.includes('scripts/ops/**'));
  assert.ok(gatePaths.humanQueue.evalConfig.includes('eval/**'));
});

test('safety invariant: ci runs on pull requests and the merge queue only, never reuses a verdict, and keeps its own gates', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /^ {2}push:/m);
  assert.match(ci, /merge_group:/);
  assert.match(ci, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
  assert.doesNotMatch(ci, /reused-sha|ci-reuse-verified|queue\/try|enqueue\/|preflight/);
  assert.match(ci, /scripts\/ops\/landing\/merge-queue-invariants\.test\.mjs/);
  assert.doesNotMatch(ci, /main-guard/);
});

test('safety invariant: land opens a pull request and waits for the merge queue, never pushing main or forcing', () => {
  const land = read('scripts/ops/landing/land.mjs');
  assert.match(land, /'pr',\s*'merge'[\s\S]*'--auto',\s*'--squash'/);
  assert.match(land, /landThroughMergeQueue\(\{/);
  assert.doesNotMatch(land, /refs\/heads\/main|--force|pushToMain/);
  assert.doesNotMatch(land, /enqueue\/|queue\/try|promote\.yml/);
  assert.doesNotMatch(land, /preflight|checkRunsOf|resolveRebaseOnlyEvidence|markReusedGreen/);
});

test('safety invariant: one landing is one full ci run; no script or workflow may need a preflight run', () => {
  for (const gone of [
    'preflight.mjs',
    'preflight-rework.mjs',
    'preflight-run-state.mjs',
    'preflight-fast-gate.mjs',
    'push-queue.mjs',
    'rebase-equivalence.mjs',
    'whole-repo-gates.mjs',
    'lane-overlap.mjs',
    'run-poll.mjs',
  ]) {
    assert.equal(existsSync(join(ROOT, 'scripts/ops/landing', gone)), false, gone);
  }
  const integrate = read('scripts/ops/landing/integrate-slice.mjs');
  assert.doesNotMatch(integrate, /preflight|push-queue/);
  assert.match(integrate, /land\.mjs/);
});

test('safety invariant: land refuses commits that change no files before it rebases or pushes', () => {
  const land = read('scripts/ops/landing/land.mjs');
  assert.ok(land.indexOf('emptyCommitsAhead()') > 0);
  assert.ok(
    land.indexOf('emptyCommitsAhead()') <
      land.indexOf("spawnSync('git', ['rebase', 'origin/main']"),
  );
});

test('safety invariant: land linearizes merge commits and stamps the owner before opening the pull request', () => {
  const land = read('scripts/ops/landing/land.mjs');
  const main = land.slice(land.indexOf('process.argv[1]'));
  assert.ok(main.indexOf('linearizeOntoUpstream') < main.indexOf('stampUnownedCommits'));
  assert.ok(main.indexOf('stampUnownedCommits') < main.indexOf('landThroughMergeQueue'));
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
    ['vitest-light', 8],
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
  assert.doesNotMatch(ci, /^ {2}browser-tests:$/m);
  assert.doesNotMatch(ci, /^ {2}e2e(?:-affected)?:$/m);
  assert.match(ci, /pack-smoke:\n[\s\S]*if: needs\.changes\.outputs\.heavy == 'true'/);
});

test('merge invariant: a non-draft pull request gets verify-core, vitest-light and ops-tests, plus native-client when it touches the native client', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(
    ci,
    /pull_request:\n\s+types:\s*\[opened, synchronize, reopened, ready_for_review\]/,
  );
  assert.match(
    ci,
    /if \[ "\$EVENT_NAME" != "pull_request" \] && \[ "\$has_code" = "true" \]; then\n\s+heavy=true\n\s+fi/,
  );
  assert.match(
    ci,
    /ops_tests=false\n\s+if printf '%s\\n' "\$changed" \| grep -qE '\^\(scripts\/\|\\\.github\/\|package\\\.json\$\|pnpm-lock\\\.yaml\$\|AGENTS\\\.md\$\|docs\/tla\/\)'; then/,
    'ops tests are chosen by the changed files alone: in a pull request as in the queue, and for a change to AGENTS.md or docs/tla too',
  );
  for (const job of ['ops-tests', 'pack-smoke']) {
    const block = ci.split(`\n  ${job}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
    assert.match(block, /if: needs\.changes\.outputs\.(heavy == 'true'|ops-tests == 'true')/, job);
  }
  const integrationBlock =
    ci.split('\n  vitest-integration:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    integrationBlock,
    /if: \(needs\.changes\.outputs\.heavy == 'true' && needs\.changes\.outputs\.needs-integration != 'false'\) \|\| needs\.changes\.outputs\.pr-integration == 'true'/,
  );
  const checkBlock = ci.split('\n  check:')[1] ?? '';
  assert.match(
    checkBlock,
    /pull_request\/true\/false \| pull_request\/false\/\* \| merge_group\/\*\/\*/,
  );
  assert.match(
    checkBlock,
    /pull request: verify-core \+ vitest-light \+ ops-tests \+ native-client \+ pr-integration only/,
  );
  assert.match(
    checkBlock,
    /case "\$VITEST_INTEGRATION_RESULT\/\$PR_INTEGRATION_ENABLED" in success\/true \| skipped\/false\) ;; \*\) exit 1 ;; esac/,
  );
  assert.match(checkBlock, /\[ "\$PACK_SMOKE_RESULT" = skipped \]/);
  const onPullRequest = checkBlock.slice(0, checkBlock.indexOf('exit 0'));
  assert.match(
    onPullRequest,
    /case "\$OPS_TESTS_RESULT\/\$OPS_TESTS_ENABLED" in success\/true \| skipped\/false\) ;; \*\) exit 1 ;; esac/,
    'a failed ops test keeps the pull request out of the queue',
  );
  assert.doesNotMatch(onPullRequest, /for result in "\$OPS_TESTS_RESULT"/);
  assert.match(ci, /grep -qE '\^\(apps\/nsh\/\|packages\/shared\/\|/);
  const nshBuildBlock = ci.split('\n  nsh-build:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(nshBuildBlock, /if: needs\.changes\.outputs\.native-client == 'true'/);
  assert.match(nshBuildBlock, /run: nsh check\n/);
  const nativeBlock = ci.split('\n  native-client:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(nativeBlock, /needs: \[changes, nsh-build\]/);
  assert.match(nativeBlock, /if: needs\.changes\.outputs\.native-client == 'true'/);
  assert.match(nativeBlock, /run: nsh test /);
  assert.match(checkBlock, /needs: \[[^\]]*nsh-build, native-client\]/);
  assert.match(
    checkBlock,
    /case "\$NSH_BUILD_RESULT\/\$NATIVE_CLIENT_ENABLED" in success\/true \| skipped\/false\) ;; \*\) exit 1 ;; esac/,
  );
  assert.match(
    checkBlock,
    /case "\$NATIVE_CLIENT_RESULT\/\$NATIVE_CLIENT_ENABLED" in success\/true \| skipped\/false\) ;; \*\) exit 1 ;; esac/,
  );
  const lightBlock = ci.split('\n  vitest-light:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(lightBlock, /if: needs\.changes\.outputs\.vitest-light == 'true'/);
  assert.match(
    checkBlock,
    /case "\$VITEST_LIGHT_RESULT\/\$VITEST_LIGHT_ENABLED" in success\/true \| skipped\/false\) ;; \*\) exit 1 ;; esac/,
  );
});

test('efficiency invariant: nsh-build restores the directory nsh builds in, and only main-scoped runs save it', () => {
  const nshBuildBlock =
    read('.github/workflows/ci.yml')
      .split('\n  nsh-build:')[1]
      ?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(nshBuildBlock, /uses: \.\/\.github\/actions\/nsh-rust-cache\n(?! +with:)/);
  const action = read('.github/actions/nsh-rust-cache/action.yml');
  assert.equal(action.match(/^ {10}apps\/nsh\/target$/gm)?.length, 2);
  const warm = read('.github/workflows/nsh-cache.yml');
  assert.match(warm, /push:\n {4}branches: \[main\]/);
  assert.match(warm, /save: 'true'/);
});

test('governance invariant: AGENTS.md points landing edits at the invariant test', () => {
  const agents = read('AGENTS.md');
  assert.match(agents, /scripts\/ops\/landing\/merge-queue-invariants\.test\.mjs/);
});

test('simplicity invariant: ci has no retry-state machine or ritual gate job', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /failed-only|ci-failed-only/);
  assert.doesNotMatch(ci, /^ {2}gates:$/m);
  assert.doesNotMatch(
    ci,
    /plan-gate|doc-refs-gate|generate-feature-map|feature-map-maintain|regression-inversion/,
  );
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

test('efficiency invariant: destroyed merge_group entries cancel superseded active merge_group runs safely', () => {
  const wf = read('.github/workflows/cancel-destroyed-merge-group.yml');
  assert.match(wf, /on:\n {2}merge_group:\n {4}types: \[destroyed\]/);
  assert.match(wf, /permissions:\n {2}actions: write\n/);
  const runBlock = wf.split('\n        run: |\n')[1] ?? '';
  assert.ok(runBlock.length > 0, 'cancel workflow must use a block run script');
  assert.doesNotMatch(runBlock, /\$\{\{/);
  assert.match(wf, /HEAD_SHA: \$\{\{ github\.event\.merge_group\.head_sha \}\}/);
  assert.match(runBlock, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(runBlock, /event=merge_group/);
  assert.match(runBlock, /!= \$self/);
  assert.match(
    runBlock,
    /\.status == "queued" or \.status == "in_progress" or \.status == "waiting" or \.status == "pending"/,
  );
});

test('tiered layout invariant: cross-os and windows checks fold into ci.yml and overlapping PR workflows are retired', () => {
  assert.equal(existsSync(join(ROOT, '.github/workflows/cross-os-ci.yml')), false);
  assert.equal(existsSync(join(ROOT, '.github/workflows/windows-test.yml')), false);
  const ci = read('.github/workflows/ci.yml');
  const crossOsBlock = ci.split('\n  cross-os:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(crossOsBlock, /if: needs\.changes\.outputs\.cross-os == 'true'/);
  assert.match(crossOsBlock, /macos-latest/);
  assert.match(crossOsBlock, /windows-latest/);
  assert.match(crossOsBlock, /test\/shell-env\.test\.ts/);
  assert.match(crossOsBlock, /test\/env-proxy\.test\.ts/);
  assert.match(crossOsBlock, /nsh check/);
  assert.match(crossOsBlock, /test\/workspace-hooks\.test\.ts/);
  assert.match(crossOsBlock, /test\/skills-mcp-sync\.test\.ts/);
  assert.match(crossOsBlock, /test\/codebuddy-windows-compat\.test\.ts/);
  assert.match(crossOsBlock, /test\/doubao-managed-runtime\.test\.ts/);
  const checkBlock = ci.split('\n  check:')[1] ?? '';
  assert.match(checkBlock, /CROSS_OS_RESULT: \$\{\{ needs\.cross-os\.result \}\}/);
  assert.match(checkBlock, /CROSS_OS_ENABLED: \$\{\{ needs\.changes\.outputs\.cross-os \}\}/);
  assert.match(
    checkBlock,
    /case "\$CROSS_OS_RESULT\/\$CROSS_OS_ENABLED" in success\/true \| skipped\/false\) ;; \*\) exit 1 ;; esac/,
  );
});

test('efficiency invariant: cross-os nsh-native, merge_group fail-fast, nsh-cache PR skip', () => {
  const ci = read('.github/workflows/ci.yml');
  const crossOsBlock = ci.split('\n  cross-os:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    crossOsBlock,
    /Verify nsh check across desktop OSes\n\s+if: needs\.changes\.outputs\.nsh-native == 'true'/,
  );
  assert.match(
    crossOsBlock,
    /Native client Rust unit tests on Windows\n\s+if: matrix\.os == 'windows-latest' && needs\.changes\.outputs\.nsh-native == 'true'/,
  );
  for (const jobName of ['vitest-light', 'vitest-integration', 'native-client', 'cross-os']) {
    const block = ci.split(`\n  ${jobName}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
    assert.match(
      block,
      /fail-fast:\s*\$\{\{\s*github\.event_name == 'merge_group'\s*\}\}/,
      jobName,
    );
  }
  const verifyCoreBlock = ci.split('\n  verify-core:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(verifyCoreBlock, /if: failure\(\) && github\.event_name == 'merge_group'/);
  assert.match(verifyCoreBlock, /PREPUSH_BASE_SHA: \$\{\{ needs\.changes\.outputs\.base-sha \}\}/);
  const nshCache = read('.github/workflows/nsh-cache.yml');
  assert.doesNotMatch(nshCache, /^ {2}pull_request:/m);
});
