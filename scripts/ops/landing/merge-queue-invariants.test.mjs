import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_VITEST_LIGHT_SHARDS } from '../ci/classify-changes.mjs';
import { DEFAULT_POLL_SECONDS, isTransientGitNetworkError } from './land.mjs';
import './merge-queue-poison.test.mjs';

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
  const integrationBlock =
    ci.split('\n  vitest-integration:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  const integrationShardMatch = /shard:\s*\[([^\]]+)\]/.exec(integrationBlock);
  assert.ok(integrationShardMatch, 'vitest-integration defines a shard matrix');
  const integrationShards = integrationShardMatch[1]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  assert.ok(
    integrationShards.length >= 1 && integrationShards.length <= 2,
    `vitest-integration shards=${integrationShards.length} > 2`,
  );
  const vitestLightBlock = ci.split('\n  vitest-light:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    vitestLightBlock,
    /shard:\s*\$\{\{\s*fromJSON\(needs\.changes\.outputs\.vitest-shards\)\s*\}\}/,
  );
  assert.ok(
    MAX_VITEST_LIGHT_SHARDS >= 1 && MAX_VITEST_LIGHT_SHARDS <= 8,
    `MAX_VITEST_LIGHT_SHARDS=${MAX_VITEST_LIGHT_SHARDS} > 8`,
  );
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
    /node scripts\/ops\/ci\/classify-changes\.mjs/,
    'ci delegates change classification to scripts/ops/ci/classify-changes.mjs',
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
  assert.match(checkBlock, /VITEST_SHARD_COUNT:/);
  assert.match(checkBlock, /vitest-light enabled with empty shard matrix/);
  const onPullRequest = checkBlock.slice(0, checkBlock.indexOf('exit 0'));
  assert.match(
    onPullRequest,
    /case "\$OPS_TESTS_RESULT\/\$OPS_TESTS_ENABLED" in success\/true \| skipped\/false\) ;; \*\) exit 1 ;; esac/,
    'a failed ops test keeps the pull request out of the queue',
  );
  assert.doesNotMatch(onPullRequest, /for result in "\$OPS_TESTS_RESULT"/);
  const nshBuildBlock = ci.split('\n  nsh-build:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    nshBuildBlock,
    /if: needs\.changes\.outputs\.native-client == 'true' && needs\.changes\.outputs\.nsh-native == 'true'/,
  );
  assert.match(nshBuildBlock, /run: nsh check\n/);
  const nativeBlock = ci.split('\n  native-client:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(nativeBlock, /needs: \[changes, nsh-build\]/);
  assert.match(
    nativeBlock,
    /always\(\) && !cancelled\(\) &&[\s\S]*needs\.changes\.outputs\.native-client == 'true' &&[\s\S]*needs\.nsh-build\.result == 'success' \|\|[\s\S]*needs\.changes\.outputs\.nsh-native != 'true' && needs\.nsh-build\.result == 'skipped'/,
  );
  assert.match(
    nativeBlock,
    /Type check \(non-native fast path\)\n\s+if: matrix\.shard == 1 && needs\.changes\.outputs\.nsh-native != 'true'\n\s+run: nsh check/,
  );
  assert.match(nativeBlock, /run: nsh test /);
  assert.match(checkBlock, /needs: \[[^\]]*nsh-build, native-client\]/);
  assert.match(checkBlock, /NSH_NATIVE_ENABLED: \$\{\{ needs\.changes\.outputs\.nsh-native \}\}/);
  assert.match(
    checkBlock,
    /case "\$NSH_BUILD_RESULT\/\$NATIVE_CLIENT_ENABLED\/\$NSH_NATIVE_ENABLED" in success\/true\/true \| skipped\/true\/false \| skipped\/false\/\*\) ;; \*\) exit 1 ;; esac/,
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
  assert.match(warm, /nsh test test\/typography\.test\.ts < \/dev\/null/);
  assert.doesNotMatch(warm, /nsh test --jobs 2/);
  const crossOs =
    read('.github/workflows/ci.yml')
      .split('\n  cross-os:')[1]
      ?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(crossOs, /uses: actions\/cache\/restore@/);
  assert.doesNotMatch(crossOs, /uses: actions\/cache@/);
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
  assert.match(crossOsBlock, /test\/oar-worker-abort\.test\.ts/);
  assert.match(crossOsBlock, /test\/oar-worker-lifecycle\.test\.ts/);
  assert.match(crossOsBlock, /test\/runner-lock\.test\.ts/);
  assert.match(crossOsBlock, /test\/runner-lock-conflict-exit\.test\.ts/);
  assert.match(crossOsBlock, /test\/s234-concurrent-account-isolation\.test\.ts/);
  assert.match(crossOsBlock, /test\/antigravity-worker-env-isolation\.test\.ts/);
  assert.match(crossOsBlock, /test\/self-update-staged-slot\.test\.ts/);
  assert.match(crossOsBlock, /test\/self-update-escape-guard\.test\.ts/);
  assert.match(crossOsBlock, /test\/self-update-drain-orchestration\.test\.ts/);
  assert.match(crossOsBlock, /scripts\/release\/verify-windows-update-smoke\.test\.mjs/);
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

function runClassifySnippet(
  ci,
  changedFiles,
  { eventName = 'pull_request', isDraft = false } = {},
) {
  const marker =
    '          if [ -z "$base_ref" ]; then\n            changed=\'package.json\'\n          else\n            changed=$(git diff --name-only "$base_ref" HEAD)\n          fi\n';
  const start = ci.indexOf(marker);
  assert.notEqual(start, -1, 'classify changed block must exist in ci.yml');
  const end = ci.indexOf('\n  verify-core:', start);
  assert.notEqual(end, -1, 'verify-core job must follow changes job');
  const snippet = ci
    .slice(start + marker.length, end)
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ci-classify-'));
  const outputPath = join(dir, 'github-output');
  try {
    const script = [
      'set -euo pipefail',
      'base_ref="deadbeef"',
      'changed="$CHANGED_FILES"',
      snippet,
    ].join('\n');
    execFileSync('bash', ['-ec', script], {
      cwd: ROOT,
      env: {
        ...process.env,
        CHANGED_FILES: changedFiles.join('\n'),
        EVENT_NAME: eventName,
        IS_DRAFT: String(isDraft),
        GITHUB_OUTPUT: outputPath,
      },
      stdio: 'pipe',
    });
    const out = {};
    for (const line of readFileSync(outputPath, 'utf8').split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('efficiency invariant: pure docs and AGENTS.md fast path skips heavy suites while preserving code, prompt, and TLA+ coverage', () => {
  const ci = read('.github/workflows/ci.yml');
  const changesBlock = ci.split('\n  changes:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(changesBlock, /docs-only:\s*\$\{\{\s*steps\.classify\.outputs\.docs-only\s*\}\}/);
  assert.doesNotMatch(changesBlock, /needs\.changes/);
  assert.equal(changesBlock.match(/filter:\s*blob:none/g)?.length, 1);

  for (const eventName of ['pull_request', 'merge_group']) {
    for (const files of [
      ['docs/architecture/01-overview.md'],
      ['AGENTS.md'],
      [
        'apps/nsh/AGENTS.md',
        'apps/daemon/AGENTS.md',
        'packages/shared/AGENTS.md',
        'scripts/README.md',
      ],
    ]) {
      const out = runClassifySnippet(ci, files, { eventName });
      assert.equal(out['has-code'], 'false', `${eventName} ${files.join(',')}`);
      assert.equal(out['docs-only'], 'true', `${eventName} ${files.join(',')}`);
      assert.equal(out['ops-tests'], 'false', `${eventName} ${files.join(',')}`);
      assert.equal(out['vitest-light'], 'false', `${eventName} ${files.join(',')}`);
      assert.equal(out['native-client'], 'false', `${eventName} ${files.join(',')}`);
      assert.equal(out['cross-os'], 'false', `${eventName} ${files.join(',')}`);
      assert.equal(out['tla-tlc'], 'false', `${eventName} ${files.join(',')}`);
      assert.equal(out.heavy, 'false', `${eventName} ${files.join(',')}`);
    }
  }

  const mixed = runClassifySnippet(ci, ['apps/server/src/index.ts', 'apps/nsh/AGENTS.md']);
  assert.equal(mixed['has-code'], 'true');
  assert.equal(mixed['docs-only'], 'false');
  assert.equal(mixed['vitest-light'], 'true');
  assert.equal(mixed['native-client'], 'false');
  assert.equal(mixed['cross-os'], 'false');
  assert.equal(mixed['ops-tests'], 'false');

  const tla = runClassifySnippet(ci, ['docs/tla/runtime/AccountPoolRotation.tla']);
  assert.equal(tla['docs-only'], 'false');
  assert.equal(tla['tla-tlc'], 'true');
  assert.equal(tla['ops-tests'], 'false');

  const daemonPr = runClassifySnippet(ci, ['apps/daemon/test/cli-worker-tools.test.ts']);
  assert.equal(daemonPr['vitest-scope'], 'apps/daemon/');
  assert.equal(daemonPr['vitest-shards'], '[1,2]');
  assert.equal(daemonPr['vitest-shard-count'], '2');

  const serverPr = runClassifySnippet(ci, ['apps/server/src/index.ts']);
  assert.equal(serverPr['vitest-scope'], 'apps/server/');
  assert.equal(serverPr['vitest-shards'], '[1,2,3,4]');

  const sharedTestPr = runClassifySnippet(ci, ['packages/shared/test/snapshot.test.ts']);
  assert.equal(sharedTestPr['native-client'], 'false');
  assert.equal(sharedTestPr['vitest-scope'], 'packages/shared/');
  assert.equal(sharedTestPr['vitest-shards'], '[1]');

  const sharedNodePr = runClassifySnippet(ci, ['packages/shared/src/node/local-api-command.ts']);
  assert.equal(sharedNodePr['native-client'], 'false');
  assert.equal(sharedNodePr['vitest-scope'], 'all');
  assert.equal(sharedNodePr['vitest-shards'], '[1,2,3,4,5,6]');

  const daemonMg = runClassifySnippet(ci, ['apps/daemon/test/cli-worker-tools.test.ts'], {
    eventName: 'merge_group',
  });
  assert.equal(daemonMg['vitest-scope'], 'all');
  assert.equal(daemonMg['vitest-shards'], '[1,2,3,4,5,6]');
  assert.equal(daemonMg.heavy, 'true');

  const promptMd = runClassifySnippet(ci, ['packages/shared/src/prompts/task.md']);
  assert.equal(promptMd['has-code'], 'true');
  assert.equal(promptMd['docs-only'], 'false');
  assert.equal(promptMd['vitest-light'], 'true');

  const serverPromptMd = runClassifySnippet(ci, ['apps/server/src/prompts/worker.md']);
  assert.equal(serverPromptMd['has-code'], 'true');
  assert.equal(serverPromptMd['docs-only'], 'false');

  const workflow = runClassifySnippet(ci, ['.github/workflows/ci.yml']);
  assert.equal(workflow['has-code'], 'true');
  assert.equal(workflow['docs-only'], 'false');
  assert.equal(workflow['ops-tests'], 'true');
  assert.equal(workflow['native-client'], 'true');
  assert.equal(workflow['cross-os'], 'true');

  const nshTs = runClassifySnippet(ci, ['apps/nsh/src/App.tsx']);
  assert.equal(nshTs['has-code'], 'true');
  assert.equal(nshTs['native-client'], 'true');
  assert.equal(nshTs['nsh-native'], 'false');
  assert.equal(nshTs['cross-os'], 'false');

  const nshRust = runClassifySnippet(ci, ['apps/nsh/native/src/lib.rs']);
  assert.equal(nshRust['has-code'], 'true');
  assert.equal(nshRust['native-client'], 'true');
  assert.equal(nshRust['nsh-native'], 'true');
  assert.equal(nshRust['cross-os'], 'true');

  const draftCode = runClassifySnippet(ci, ['apps/server/src/index.ts'], {
    eventName: 'pull_request',
    isDraft: true,
  });
  assert.equal(draftCode['has-code'], 'true');
  assert.equal(draftCode['vitest-light'], 'false');
  assert.equal(draftCode['native-client'], 'false');

  const siteHomePr = runClassifySnippet(ci, ['site/src/components/Home.astro']);
  assert.equal(siteHomePr['has-code'], 'true');
  assert.equal(siteHomePr['needs-integration'], 'true');
  assert.equal(siteHomePr['pr-integration'], 'true');

  const siteHomeMg = runClassifySnippet(ci, ['site/src/components/Home.astro'], {
    eventName: 'merge_group',
  });
  assert.equal(siteHomeMg['has-code'], 'true');
  assert.equal(siteHomeMg['needs-integration'], 'true');
  assert.equal(siteHomeMg['pr-integration'], 'true');

  const verifyCoreBlock = ci.split('\n  verify-core:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(verifyCoreBlock, /filter: blob:none/);
  assert.match(verifyCoreBlock, /governance invariant: AGENTS\.md/);
  assert.match(verifyCoreBlock, /sync-agents-topology\.mjs --check/);
  assert.match(verifyCoreBlock, /public-content-gate\.mjs/);
  assert.match(verifyCoreBlock, /arch-doc-sync-gate\.mjs/);
  assert.match(verifyCoreBlock, /readme-hero-locale\.test\.mjs/);
});

test('efficiency invariant: nsh-build skips artifact upload on non-native cache hits and native-client restores cache directly', () => {
  const ci = read('.github/workflows/ci.yml');
  const nshBuildBlock = ci.split('\n  nsh-build:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    nshBuildBlock,
    /artifact-uploaded:\s*\$\{\{\s*needs\.changes\.outputs\.nsh-native == 'true' \|\| steps\.rust-cache\.outputs\.cache-hit != 'true'\s*\}\}/,
  );
  assert.match(
    nshBuildBlock,
    /id: rust-cache\n\s+uses: \.\/\.github\/actions\/nsh-rust-cache\n(?! +with:)/,
  );
  assert.match(
    nshBuildBlock,
    /Prebuild native test runner\n\s+if: needs\.changes\.outputs\.nsh-native == 'true' \|\| steps\.rust-cache\.outputs\.cache-hit != 'true'/,
  );
  assert.match(
    nshBuildBlock,
    /Pack native build artifact\n\s+if: needs\.changes\.outputs\.nsh-native == 'true' \|\| steps\.rust-cache\.outputs\.cache-hit != 'true'/,
  );
  assert.match(
    nshBuildBlock,
    /uses: actions\/upload-artifact@[^\n]+\n\s+if: needs\.changes\.outputs\.nsh-native == 'true' \|\| steps\.rust-cache\.outputs\.cache-hit != 'true'/,
  );
  const nativeBlock = ci.split('\n  native-client:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    nativeBlock,
    /if: needs\.nsh-build\.outputs\.artifact-uploaded != 'true'\n\s+uses: \.\/\.github\/actions\/nsh-rust-cache/,
  );
  assert.match(
    nativeBlock,
    /uses: actions\/download-artifact@[^\n]+\n\s+if: needs\.nsh-build\.outputs\.artifact-uploaded == 'true'/,
  );
  assert.match(
    nativeBlock,
    /Extract native build artifact\n\s+if: needs\.nsh-build\.outputs\.artifact-uploaded == 'true'/,
  );
});

function runCodeqlDetectSnippet(
  codeql,
  changedFiles,
  { eventName = 'pull_request', isDraft = false } = {},
) {
  const startMarker = '          set -euo pipefail\n';
  const start = codeql.indexOf(startMarker);
  assert.notEqual(start, -1, 'detect script must exist in codeql.yml');
  const end = codeql.indexOf('\n  analyze:', start);
  assert.notEqual(end, -1, 'analyze job must follow detect job in codeql.yml');
  const rawSnippet = codeql
    .slice(start, end)
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');
  const changedMarker =
    'if [ -z "$base_ref" ]; then\n  changed=\'package.json\'\nelse\n  changed=$(git diff --name-only "$base_ref" HEAD)\nfi';
  assert.ok(
    rawSnippet.includes(changedMarker),
    'codeql.yml must derive changed files from git diff',
  );
  const snippet = rawSnippet.replace(changedMarker, 'changed="$CHANGED_FILES"');
  const dir = mkdtempSync(join(tmpdir(), 'cairn-codeql-detect-'));
  const outputPath = join(dir, 'github-output');
  try {
    execFileSync('bash', ['-ec', snippet], {
      cwd: dir,
      env: {
        ...process.env,
        CHANGED_FILES: changedFiles.join('\n'),
        EVENT_NAME: eventName,
        EVENT_BASE: '',
        IS_DRAFT: String(isDraft),
        GITHUB_OUTPUT: outputPath,
      },
      stdio: 'pipe',
    });
    const out = {};
    for (const line of readFileSync(outputPath, 'utf8').split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('efficiency invariant: custom CodeQL workflow is path-scoped, pinned, and excludes ruby', () => {
  assert.equal(existsSync(join(ROOT, '.github/workflows/codeql.yml')), true);
  const codeql = read('.github/workflows/codeql.yml');
  assert.match(codeql, /^concurrency:\n {2}group: /m);
  assert.doesNotMatch(codeql, /\bruby\b/i);
  for (const line of codeql.split('\n')) {
    const useMatch = /^\s*uses:\s*(\S+)/.exec(line);
    if (!useMatch) continue;
    assert.match(useMatch[1], /@[0-9a-f]{40}$/, `unpinned action: ${useMatch[1]}`);
  }
  assert.match(codeql, /category:\s*\/language:\$\{\{\s*matrix\.language\s*\}\}/);

  for (const eventName of ['push', 'schedule']) {
    const out = runCodeqlDetectSnippet(codeql, [], { eventName });
    assert.equal(out['should-run'], 'true');
    assert.deepEqual(JSON.parse(out.languages), ['javascript-typescript', 'rust', 'actions']);
  }

  const draftPr = runCodeqlDetectSnippet(codeql, ['apps/server/src/index.ts'], { isDraft: true });
  assert.equal(draftPr['should-run'], 'false');

  for (const skipFiles of [
    ['docs/tla/runtime/AccountSwitchHandoffCompaction.tla'],
    ['docs/ops/ci-playbook.md'],
    ['infra/homebrew/Casks/cairn.rb'],
  ]) {
    const out = runCodeqlDetectSnippet(codeql, skipFiles);
    assert.equal(out['should-run'], 'false', skipFiles.join(','));
  }

  const tsOnly = runCodeqlDetectSnippet(codeql, ['apps/server/src/index.ts']);
  assert.equal(tsOnly['should-run'], 'true');
  assert.deepEqual(JSON.parse(tsOnly.languages), ['javascript-typescript']);

  const rsOnly = runCodeqlDetectSnippet(codeql, ['apps/nsh/native/src/lib.rs']);
  assert.equal(rsOnly['should-run'], 'true');
  assert.deepEqual(JSON.parse(rsOnly.languages), ['rust']);

  const wfOnly = runCodeqlDetectSnippet(codeql, ['.github/workflows/codeql.yml']);
  assert.equal(wfOnly['should-run'], 'true');
  assert.deepEqual(JSON.parse(wfOnly.languages), ['actions']);

  const mixed = runCodeqlDetectSnippet(codeql, [
    'apps/nsh/src/App.tsx',
    'apps/nsh/native/Cargo.toml',
  ]);
  assert.equal(mixed['should-run'], 'true');
  assert.deepEqual(JSON.parse(mixed.languages), ['javascript-typescript', 'rust']);
});

test('efficiency invariant: tla-tlc runs incremental checks on PRs and always full checks on merge_group', () => {
  const ci = read('.github/workflows/ci.yml');
  const tlaBlock = ci.split('\n  tla-tlc:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(tlaBlock, /fetch-depth:\s*0/);
  assert.match(tlaBlock, /filter:\s*blob:none/);
  assert.match(tlaBlock, /EVENT_NAME: \$\{\{ github\.event_name \}\}/);
  assert.match(tlaBlock, /BASE_SHA: \$\{\{ needs\.changes\.outputs\.base-sha \}\}/);
  assert.match(tlaBlock, /"\$EVENT_NAME" = "pull_request".*--base-sha "\$BASE_SHA"/s);
  assert.match(tlaBlock, /else[\s\S]*--full/);
});

test('efficiency invariant: verify-core uses unified blobless checkout and parallel read-only gates without mutators', () => {
  const ci = read('.github/workflows/ci.yml');
  const verifyCore = ci.split('\n  verify-core:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(verifyCore, /filter:\s*blob:none/);
  assert.equal(verifyCore.match(/uses: actions\/checkout@/g)?.length, 1);
  const warmIdx = verifyCore.indexOf('Warm diff blobs for blobless checkout');
  const parallelIdx = verifyCore.indexOf('run-parallel-gates.mjs');
  assert.ok(warmIdx > 0 && parallelIdx > warmIdx, 'blob warm must precede parallel gates');

  const heredocs = [
    ...verifyCore.matchAll(/run-parallel-gates\.mjs[^\n]*<<'EOF'\n([\s\S]*?)\n\s+EOF/g),
  ];
  assert.ok(heredocs.length >= 4, `expected >= 4 parallel gate pools, got ${heredocs.length}`);
  const parallelBody = heredocs.map((m) => m[1]).join('\n');
  for (const mutator of ['knip-production-gate.test.mjs', 'run-s175-gates.mjs', 'db:generate']) {
    assert.equal(
      parallelBody.includes(mutator),
      false,
      `mutating check ${mutator} must stay serial outside run-parallel-gates`,
    );
  }

  const opsTests = ci.split('\n  ops-tests:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(opsTests, /scripts\/ops\/ci\/run-parallel-gates\.test\.mjs/);
});
