import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import {
  cancelSupersededRuns,
  evaluateRoundGuard,
  extractCiFailedTestFiles,
  fastGateInvocation,
  isActivePreflightRun,
  MAX_CONCURRENT_PREFLIGHT_RUNS,
  PREFLIGHT_PUSH_POOL,
  PREFLIGHT_RUN_APPEARANCE_TIMEOUT_MS,
  parsePreflightArgs,
  preflightCapacityDecision,
  preflightRun,
  rerunFailedJobsArgs,
  reuseRunForUnchangedTip,
  runFastGateBeforePush,
  upsertPreflightReason,
  waitForPreflightCapacity,
  waitForPreflightRun,
  watchVerdict,
  withPreflightAdmission,
} from './preflight.mjs';
import {
  emptyCommitsAhead,
  failedGreenContexts,
  fetchCheckRuns,
  isCheckLagRefusal,
  isTransientGitNetworkError,
  laneName,
  linearizeOntoUpstream,
  localLane,
  machineLaneId,
  missingGreenContexts,
  preflightRef,
  pushToMain,
  resolveRebaseOnlyEvidence,
  stampCommand,
  stampUnownedCommits,
  unownedCommits,
} from './push-queue.mjs';
import { pollRunToCompletion, RUN_POLL_SECONDS, RUN_READ_FAILURES_MAX } from './run-poll.mjs';
import { OPS_LANDING_TESTS, WHOLE_REPO_GATES } from './whole-repo-gates.mjs';

const X = 'a'.repeat(40);

test('commits without an Amp-Thread-ID or Lane trailer are the ones that get stamped', () => {
  const commits = [
    { sha: '1', body: 'a\n\nAmp-Thread-ID: https://ampcode.com/threads/T-1\n' },
    { sha: '2', body: 'b\n\nsome text\n' },
    { sha: '3', body: 'c\n\nLane: mac/wt\n' },
    { sha: '4', body: 'd mentions Lane: x in the subject\n' },
  ];
  assert.deepEqual(unownedCommits(commits), ['2', '4']);
});

test('the lane name is machine id and worktree, safe for a trailer and a shell quote', () => {
  assert.equal(
    laneName('m-0123abcd', 'ecstatic-brahmagupta-aee8fe'),
    'm-0123abcd/ecstatic-brahmagupta-aee8fe',
  );
  assert.equal(laneName("my id's", 'wt dir'), 'my-id-s/wt-dir');
  assert.match(stampCommand('mac/wt'), /--trailer 'Lane: mac\/wt'/);
});

test('a machine keeps one lane id, two machines differ, and a damaged id is refused', () => {
  const root = makeTestTempDir('lane-id-');
  try {
    const id = machineLaneId(join(root, 'a'));
    assert.equal(machineLaneId(join(root, 'a')), id);
    assert.notEqual(machineLaneId(join(root, 'b')), id);
    writeFileSync(join(root, 'a/.config/cairn-dev/lane-machine-id'), 'my-host.local\n');
    assert.throws(() => machineLaneId(join(root, 'a')), /delete it and run again/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('two worktrees with the same basename get different lanes, each stable across rounds', () => {
  const root = makeTestTempDir('lane-same-basename-');
  try {
    const home = join(root, 'home');
    const first = localLane(join(root, 'one/wt'), home);
    const second = localLane(join(root, 'two/wt'), home);
    assert.notEqual(first, second);
    assert.equal(localLane(join(root, 'one/wt'), home), first);
    assert.match(first, /^m-[0-9a-f]{8}\/wt-[0-9a-f]{6}$/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('the landing gate needs the single green-main aggregate check', () => {
  const run = (name, conclusion) => ({ name, conclusion });
  assert.deepEqual(missingGreenContexts([]), ['check']);
  assert.deepEqual(missingGreenContexts([run('pack-smoke', 'success')]), ['check']);
  assert.equal(missingGreenContexts([run('check', 'success')]).length, 0);
  assert.deepEqual(missingGreenContexts([run('check', 'skipped')]), ['check']);
  assert.equal(
    missingGreenContexts([run('check', 'success'), run('pack-smoke', 'failure')]).length,
    0,
  );
});

test('the verdict comes from the run conclusion, never from a failed watch', () => {
  assert.deepEqual(watchVerdict('completed', 'success', 1), {
    verdict: 'green',
    conclusion: 'success',
  });
  assert.deepEqual(watchVerdict('completed', 'failure', 1), {
    verdict: 'red',
    conclusion: 'failure',
  });
  assert.equal(watchVerdict('in_progress', null, 1).verdict, 'unreadable');
  assert.equal(watchVerdict(null, null, 1).verdict, 'unreadable');
  assert.equal(watchVerdict(null, null, 0).verdict, 'unreadable');
});

test('the pre-flight ref and run lookup are lane-scoped', () => {
  assert.equal(preflightRef('mac/wt'), 'refs/heads/preflight/mac/wt');
  const ci = {
    id: 1,
    name: 'ci',
    path: '.github/workflows/ci.yml',
    head_sha: 'S',
    head_branch: 'preflight/mac/wt',
    html_url: 'https://example/run/1',
  };
  assert.equal(
    preflightRun(
      [
        { name: 'ci', path: '.github/workflows/ci.yml', head_sha: 'S', head_branch: 'queue/main' },
        ci,
      ],
      'S',
      'preflight/mac/wt',
    ),
    ci,
  );
  assert.equal(preflightRun([ci], 'S', 'preflight/other/wt'), null);
  assert.equal(preflightRun([{ ...ci, head_sha: 'other' }], 'S', 'preflight/mac/wt'), null);
  const customNamedCi = { ...ci, name: 'fix: a commit title used as the run name' };
  assert.equal(preflightRun([customNamedCi], 'S', 'preflight/mac/wt'), customNamedCi);
  assert.equal(
    preflightRun([{ ...ci, path: '.github/workflows/other.yml' }], 'S', 'preflight/mac/wt'),
    null,
  );
  assert.equal(
    preflightRun([ci], 'S', 'preflight/mac/wt', { priorRunIds: new Set([ci.id]) }),
    null,
  );
  assert.equal(preflightRun([], 'S', 'preflight/mac/wt'), null);
});

test('failedGreenContexts flags only required contexts that went red', () => {
  const run = (name, conclusion) => ({ name, conclusion });
  assert.deepEqual(
    failedGreenContexts([
      run('check', 'failure'),
      run('pack-smoke', 'success'),
      run('e2e (3)', 'failure'),
      run('browser-tests', 'in_progress'),
    ]),
    ['check'],
  );
  assert.deepEqual(failedGreenContexts([run('check', 'cancelled')]), ['check']);
  assert.deepEqual(failedGreenContexts([run('check', 'in_progress')]), []);
});

test('fetchCheckRuns paginates so a green check on a later page still counts', () => {
  const seen = [];
  const runs = fetchCheckRuns({
    repo: 'o/r',
    sha: X,
    gh: (args) => {
      seen.push(args);
      return [
        {
          check_runs: [{ name: 'pack-smoke', conclusion: 'success' }],
        },
        { check_runs: [{ name: 'check', conclusion: 'success' }] },
      ];
    },
  });
  assert.deepEqual(missingGreenContexts(runs), []);
  assert.ok(seen[0].includes('--paginate') && seen[0].includes('--slurp'));
});

test('fetchCheckRuns returns null when the commit is unknown to GitHub', () => {
  assert.equal(
    fetchCheckRuns({
      repo: 'o/r',
      sha: X,
      gh: () => {
        throw new Error('gh: No commit found for the ref (HTTP 404)');
      },
    }),
    null,
  );
});

test('preflight and push-queue stamp unowned commits with the same machine lane', () => {
  const root = makeTestTempDir('preflight-stamp-');
  try {
    const bare = join(root, 'origin.git');
    const work = join(root, 'wt');
    const bin = join(root, 'bin');
    mkdirSync(bare, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(bare, ['init', '--bare', '-b', 'main']);
    git(root, ['clone', bare, work]);
    git(work, ['config', 'user.email', 'test@example.com']);
    git(work, ['config', 'user.name', 'Test']);
    git(work, ['commit', '--allow-empty', '-m', 'init']);
    git(work, ['push', '-u', 'origin', 'main']);
    mkdirSync(join(work, 'scripts/ops/landing'), { recursive: true });
    mkdirSync(join(work, 'scripts/lib'), { recursive: true });
    for (const file of [
      'ops/landing/preflight-fast-gate.mjs',
      'ops/landing/revert-guard.mjs',
      'ops/security/secret-scan.mjs',
      'lib/gate-scope.mjs',
      'lib/diff-base.mjs',
      'gates/allowlist-commit-gate.mjs',
      'gates/public-content-gate.mjs',
      'gates/public-content-allowlist.json',
      'testing/test-admission.mjs',
      'testing/heavy-slots.mjs',
      'testing/owned-process.mjs',
      'testing/e2e-affected-rules.mjs',
      'testing/e2e-affected-shards.mjs',
      'release/prepush.mjs',
      'testing/scrub-git-env.mjs',
    ]) {
      const dst = join(work, 'scripts', file);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../..', 'scripts', file), dst);
      git(work, ['add', `scripts/${file}`]);
    }
    symlinkSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../node_modules'),
      join(root, 'node_modules'),
    );
    for (const [file, text] of [
      [
        '.github/workflows/ci.yml',
        'jobs:\n  c:\n    steps:\n      - run: node scripts/stub-gate.mjs\n',
      ],
      ['scripts/stub-gate.mjs', ''],
      ['scripts/gates/lessons-freeze-gate.mjs', ''],
      ['scripts/gates/import-cycle-gate.mjs', ''],
      ['scripts/gates/type-escape-ratchet.mjs', ''],
      ['scripts/gates/comment-source-gate.mjs', ''],
      ['scripts/gates/file-lines-ratchet.mjs', ''],
      ['scripts/gates/unicode-text-matching-gate.mjs', ''],
    ]) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      writeFileSync(join(work, file), text);
      git(work, ['add', file]);
    }
    git(work, ['commit', '-m', 'add fast gate']);
    git(work, ['push', 'origin', 'main']);
    git(work, ['checkout', '-b', 'feature']);
    writeFileSync(join(work, 'unowned.txt'), 'unowned\n');
    git(work, ['add', 'unowned.txt']);
    git(work, ['commit', '-m', 'unowned change']);

    const ghStub = join(bin, 'gh');
    writeFileSync(
      ghStub,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const apiArg = args.find((a) => a.includes('head_sha=')) || '';
const sha = (apiArg.match(/head_sha=([0-9a-f]+)/) || [])[1] || '';
const branch = 'preflight/' + process.env.STUB_LANE;
const checkRunsSha = args.join(' ').match(/commits\\/([0-9a-f]+)\\/check-runs/)?.[1];
const git = (...a) => require('node:child_process').execFileSync('git', a, { encoding: 'utf8' }).trim();
const during = process.env.STUB_COMMIT_DURING;
const queries = { wait: 'workflows/ci.yml/runs?per_page=100', lookup: 'head_sha=' };
const seen = process.env.HOME + '/.status-read';
const secondStatusRead = during === 'watch' && apiArg && (require('node:fs').existsSync(seen) || (require('node:fs').writeFileSync(seen, ''), false));
if (secondStatusRead || (queries[during] && args.some((a) => a.includes(queries[during])))) {
  if (git('log', '-1', '--format=%s') !== 'during ' + during) { require('node:fs').writeFileSync('during-' + during + '.txt', 'x'); git('add', 'during-' + during + '.txt'); git('commit', '-q', '-m', 'during ' + during); }
}
if (during === 'gate' && args.some((a) => a.includes('workflows/ci.yml/runs?per_page=100'))) {
  console.error('asked for a CI slot for a HEAD that had already moved');
}
let checkRuns = [];
if (process.env.STUB_QUEUE && checkRunsSha && checkRunsSha === git('rev-parse', 'HEAD') && git('ls-remote', 'origin', 'refs/heads/preflight/*').startsWith(checkRunsSha)) {
  checkRuns = ['check'].map((name) => ({ name, conclusion: 'success' }));
}
console.log(JSON.stringify(checkRunsSha ? [{ check_runs: checkRuns }] : { workflow_runs: [{ id: 1, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha, head_branch: branch, html_url: 'https://example/run/1', status: 'completed', conclusion: 'success' }] }));
`,
    );
    chmodSync(ghStub, 0o755);
    const pnpmStub = join(bin, 'pnpm');
    writeFileSync(
      pnpmStub,
      '#!/bin/sh\nif [ "$STUB_COMMIT_DURING $1" = "gate test:changed" ]; then echo x > during-gate.txt && git add during-gate.txt && git commit -q -m "during gate"; fi\n',
    );
    chmodSync(pnpmStub, 0o755);
    const gitleaksStub = join(bin, 'gitleaks');
    writeFileSync(
      gitleaksStub,
      '#!/bin/sh\ncat > /dev/null\nif [ -n "$STUB_LEAKS" ]; then exit "$STUB_LEAKS"; fi\n',
    );
    chmodSync(gitleaksStub, 0o755);
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });

    const preflightScript = join(dirname(fileURLToPath(import.meta.url)), 'preflight.mjs');
    const stubbedEnv = (extraEnv) => ({
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      STUB_LANE: localLane(work, home),
      CAIRN_PREFLIGHT_GATE_WRAPPER: '',
      CAIRN_HEAVY_SLOTS_DIR: join(root, 'slots'),
      ...extraEnv,
    });
    const preflight = (extraEnv, args = []) =>
      spawnSync(process.execPath, [preflightScript, ...args], {
        cwd: work,
        encoding: 'utf8',
        env: stubbedEnv(extraEnv),
      });
    git(work, ['config', 'push.followTags', 'true']);
    git(work, ['tag', '-a', '-m', 'never gated', 'local-only', 'main']);
    const leaking = preflight({ STUB_LEAKS: '1' });
    assert.notEqual(leaking.status, 0);
    assert.match(leaking.stderr, /rotate it first/);
    assert.equal(git(work, ['ls-remote', 'origin', 'refs/heads/preflight/*']), '');
    const run = preflight({});
    assert.equal(run.status, 0, run.stderr);
    assert.equal(git(work, ['ls-remote', '--tags', 'origin']), '');
    const body = git(work, ['log', '-1', '--format=%B', 'HEAD']);
    const id = readFileSync(join(home, '.config/cairn-dev/lane-machine-id'), 'utf8').trim();
    const lane = localLane(work, home);
    assert.match(id, /^m-[0-9a-f]{8}$/);
    assert.match(body, new RegExp(`^Lane: ${lane}$`, 'm'));
    assert.ok(!`${body}\n${run.stdout}`.includes(laneName(hostname(), 'wt')));
    const headSha = git(work, ['rev-parse', 'HEAD']);
    const remoteSha = git(work, ['ls-remote', 'origin', preflightRef(lane)]).split(/\s+/)[0];
    assert.equal(remoteSha, headSha);

    writeFileSync(join(work, 'unowned-after.txt'), 'unowned\n');
    git(work, ['add', 'unowned-after.txt']);
    git(work, ['commit', '-m', 'unowned change after preflight']);
    const remoteMain = () => git(work, ['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0];
    const mainBefore = remoteMain();
    const queued = spawnSync(
      process.execPath,
      [join(dirname(fileURLToPath(import.meta.url)), 'push-queue.mjs')],
      {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          STUB_LANE: localLane(work, home),
        },
      },
    );
    assert.equal(queued.status, 1, queued.stderr);
    assert.match(queued.stderr, /no green ci evidence/);
    assert.match(
      git(work, ['log', '-1', '--format=%B', 'HEAD']),
      new RegExp(`^Lane: ${lane}$`, 'm'),
    );
    assert.equal(remoteMain(), mainBefore);

    const remotePreflight = () =>
      git(work, ['ls-remote', 'origin', preflightRef(lane)]).split(/\s+/)[0];
    for (const moment of ['gate', 'wait']) {
      const moved = preflight({ STUB_COMMIT_DURING: moment });
      assert.equal(moved.status, 1, `${moment}: ${moved.stderr}`);
      assert.match(moved.stderr, /HEAD moved/);
      assert.doesNotMatch(moved.stderr, /already moved/);
      assert.equal(git(work, ['log', '-1', '--format=%s', 'HEAD']), `during ${moment}`);
      assert.equal(remotePreflight(), headSha);
    }

    for (const [moment, args] of [
      ['lookup', ['--reason', 'test moved head at lookup']],
      ['watch', ['--wait', '--reason', 'test moved head at watch']],
    ]) {
      rmSync(join(home, '.status-read'), { force: true });
      const moved = preflight({ STUB_COMMIT_DURING: moment }, args);
      assert.equal(moved.status, 1, `${moment}: ${moved.stdout}${moved.stderr}`);
      assert.match(moved.stderr, /HEAD moved/);
      assert.doesNotMatch(moved.stdout, /push-queue will accept|rerun with --wait/);
    }

    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const gitStub = join(bin, 'git');
    writeFileSync(
      gitStub,
      `#!/bin/sh\nif [ "$STUB_COMMIT_DURING $1" = "push push" ]; then echo x > during-push.txt && '${realGit}' add during-push.txt && '${realGit}' commit -q -m "during push"; fi\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(gitStub, 0o755);
    const movedAtPush = preflight({ STUB_COMMIT_DURING: 'push' }, [
      '--reason',
      'test moved head at push',
    ]);
    assert.equal(movedAtPush.status, 1, movedAtPush.stderr);
    assert.equal(git(work, ['log', '-1', '--format=%s', 'HEAD']), 'during push');
    assert.equal(remotePreflight(), git(work, ['rev-parse', 'HEAD~1']));

    const waited = spawnSync(
      process.execPath,
      [
        join(dirname(fileURLToPath(import.meta.url)), 'push-queue.mjs'),
        '--wait',
        '--reason',
        're-preflight queued head',
      ],
      {
        cwd: work,
        encoding: 'utf8',
        env: stubbedEnv({
          STUB_QUEUE: '1',
          PUSH_QUEUE_POLL_SECONDS: '0.1',
          PUSH_QUEUE_WAIT_MINUTES: '5',
        }),
      },
    );
    const landed = git(work, ['rev-parse', 'HEAD']);
    assert.equal(waited.status, 0, `${waited.stdout}${waited.stderr}`);
    assert.equal(git(work, ['log', '-1', '--format=%s', landed]), 'during push');
    assert.equal(remotePreflight(), '');
    assert.equal(remoteMain(), landed);
    assert.equal(git(work, ['ls-remote', '--tags', 'origin']), '');

    const beforeRevert = remotePreflight();
    git(work, ['rm', '-q', 'scripts/stub-gate.mjs']);
    git(work, ['commit', '-qm', 'accidentally drop stub gate']);
    const reverted = preflight({}, ['--reason', 'test revert guard']);
    assert.notEqual(reverted.status, 0);
    assert.match(reverted.stderr, /undeclared revert/);
    assert.equal(remotePreflight(), beforeRevert);
  } finally {
    releaseTestTempDir(root);
  }
});

test('isTransientGitNetworkError recognises transient TLS, network and shared-ref races', () => {
  assert.equal(
    isTransientGitNetworkError(
      new Error(
        'fatal: unable to access https://github.com: LibreSSL SSL_connect: SSL_ERROR_SYSCALL',
      ),
    ),
    true,
  );
  assert.equal(isTransientGitNetworkError(new Error('gh: HTTP 403 (secondary throttle)')), true);
  assert.equal(isTransientGitNetworkError(new Error('fatal: bad revision HEAD')), false);

  const truncatedListing = Object.assign(new Error('Command failed: git ls-remote origin'), {
    stderr:
      'error: RPC failed; curl 18 Transferred a partial file\nerror: 5 bytes of body are still expected\nfatal: expected flush after ref listing\n',
  });
  assert.equal(isTransientGitNetworkError(truncatedListing), true);

  for (const reason of [
    'is at 7d69ef17fade78995ff2289f9768ce6e7aed78ab but expected 65f587b2647f07abfbc9d09cf57d981ac68283ec',
    "Unable to create '/repo/.git/refs/remotes/origin/main.lock': File exists.",
  ]) {
    assert.equal(
      isTransientGitNetworkError({
        stderr: `error: cannot lock ref 'refs/remotes/origin/main': ${reason}\n`,
      }),
      true,
      reason,
    );
  }
});

test('preflight capacity counts only active preflight runs and admits below three', () => {
  assert.equal(MAX_CONCURRENT_PREFLIGHT_RUNS, 3);
  for (const status of ['queued', 'in_progress', 'waiting', 'requested']) {
    assert.equal(isActivePreflightRun({ status, head_branch: 'preflight/a' }), true);
  }
  assert.equal(isActivePreflightRun({ status: 'completed', head_branch: 'preflight/a' }), false);
  assert.equal(isActivePreflightRun({ status: 'queued', head_branch: 'queue/try/a' }), false);
  assert.equal(isActivePreflightRun({ status: 'in_progress', head_branch: 'main' }), false);

  assert.deepEqual(preflightCapacityDecision({ activeCount: 0 }), { action: 'push' });
  assert.deepEqual(preflightCapacityDecision({ activeCount: 1 }), { action: 'push' });
  assert.deepEqual(preflightCapacityDecision({ activeCount: 2 }), { action: 'push' });
  assert.deepEqual(preflightCapacityDecision({ activeCount: 3 }), {
    action: 'wait',
    activeCount: 3,
    maxRuns: 3,
  });
  assert.deepEqual(preflightCapacityDecision({ activeCount: 4, bypass: true }), { action: 'push' });
});

test('waitForPreflightCapacity waits for a free slot and degrades open when the count API fails', () => {
  const pages = [
    [
      { status: 'queued', head_branch: 'preflight/a' },
      { status: 'in_progress', head_branch: 'preflight/b' },
      { status: 'in_progress', head_branch: 'preflight/c' },
    ],
    [
      { status: 'in_progress', head_branch: 'preflight/a' },
      { status: 'in_progress', head_branch: 'preflight/b' },
    ],
  ];
  const sleeps = [];
  let calls = 0;
  const waited = waitForPreflightCapacity({
    repo: 'o/r',
    gh: () => {
      calls += 1;
      return { workflow_runs: pages[calls - 1] ?? [] };
    },
    sleep: (seconds) => sleeps.push(seconds),
    log: () => {},
    pollSeconds: 1,
  });
  assert.equal(waited.ok, true);
  assert.equal(waited.activeCount, 2);
  assert.deepEqual(sleeps, [1]);

  const degraded = waitForPreflightCapacity({
    repo: 'o/r',
    gh: () => {
      throw new Error('api down');
    },
    sleep: () => {},
    log: () => {},
  });
  assert.deepEqual(degraded, { ok: true, degraded: true });
});

test('preflight fast gate invokes preflight-fast-gate locally or via CAIRN_PREFLIGHT_GATE_WRAPPER', () => {
  const local = fastGateInvocation({ env: {} });
  assert.equal(local.command, process.execPath);
  assert.deepEqual(local.args, ['scripts/ops/landing/preflight-fast-gate.mjs']);
  assert.equal(local.runner, 'local exact tree');

  const wrapped = fastGateInvocation({ env: { CAIRN_PREFLIGHT_GATE_WRAPPER: 'runner --' } });
  assert.equal(wrapped.command, process.execPath);
  assert.deepEqual(wrapped.args, ['scripts/ops/landing/preflight-fast-gate.mjs']);
  assert.equal(wrapped.runner, 'CAIRN_PREFLIGHT_GATE_WRAPPER');

  const calls = [];
  const result = runFastGateBeforePush({
    root: '/wt',
    invocation: wrapped,
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    },
  });
  assert.equal(result.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cwd, '/wt');
});

test('a new preflight push cancels only older runs and leaves newer runs on the same ref alive', () => {
  const run = (id, patch) => ({
    id,
    name: 'ci',
    path: '.github/workflows/ci.yml',
    status: 'in_progress',
    head_branch: 'preflight/host/lane',
    head_sha: 'a'.repeat(40),
    created_at: '2026-11-27T09:00:00Z',
    ...patch,
  });
  const calls = [];
  const cancelled = cancelSupersededRuns({
    repo: 'xiechimon/cairn',
    ref: 'preflight/host/lane',
    sha: 'b'.repeat(40),
    gh: (args) => {
      calls.push(args.at(-1));
      return {
        workflow_runs: [
          run(1, {}),
          run(2, { status: 'queued' }),
          run(3, { status: 'completed' }),
          run(4, { head_sha: 'b'.repeat(40), created_at: '2026-11-27T09:01:00Z' }),
          run(5, { head_branch: 'preflight/host/other' }),
          run(6, { name: 'promote' }),
          run(7, { head_sha: 'c'.repeat(40), created_at: '2026-11-27T09:02:00Z' }),
        ],
      };
    },
    cancel: (id) => id !== 2,
    log: () => {},
  });
  assert.deepEqual(cancelled, [1]);
  assert.match(calls[0], /branch=preflight%2Fhost%2Flane/);
});

test('an unreadable run list never blocks a preflight push', () => {
  const cancelled = cancelSupersededRuns({
    repo: 'xiechimon/cairn',
    ref: 'preflight/host/lane',
    sha: 'b'.repeat(40),
    gh: () => {
      throw new Error('HTTP 502');
    },
    cancel: () => assert.fail('nothing to cancel'),
    log: () => {},
  });
  assert.deepEqual(cancelled, []);
});

test('runs this push is about to replace do not count against the preflight cap', () => {
  const run = (id, head_branch) => ({
    id,
    name: 'ci',
    path: '.github/workflows/ci.yml',
    status: 'in_progress',
    head_branch,
  });
  const verdict = waitForPreflightCapacity({
    repo: 'xiechimon/cairn',
    gh: () => ({
      workflow_runs: [run(1, 'preflight/host/lane'), run(2, 'preflight/host/other')],
    }),
    sleep: () => assert.fail('must not wait on its own stale run'),
    replaced: (item) => item.head_branch === 'preflight/host/lane',
    log: () => {},
  });
  assert.deepEqual(verdict, { ok: true, activeCount: 1 });
});

test('resolveRebaseOnlyEvidence reuses a green tested SHA only for a clean rebase with identical patches', () => {
  const greenChecks = ['check'].map((name) => ({
    name,
    conclusion: 'success',
  }));
  const reused = resolveRebaseOnlyEvidence({
    pushedSha: 'rebased-s2',
    candidateShas: ['red-sha', 's1-tested'],
    isCleanRebase: (testedSha, headSha) => testedSha === 's1-tested' && headSha === 'rebased-s2',
    checkRunsOf: (sha) =>
      sha === 's1-tested' ? greenChecks : [{ name: 'check', conclusion: 'failure' }],
  });
  assert.deepEqual(reused, { ok: true, sha: 's1-tested', mode: 'rebase-only' });

  const modified = resolveRebaseOnlyEvidence({
    pushedSha: 'edited-s2',
    candidateShas: ['s1-tested'],
    isCleanRebase: () => false,
    checkRunsOf: () => greenChecks,
  });
  assert.deepEqual(modified, { ok: false });

  const redSource = resolveRebaseOnlyEvidence({
    pushedSha: 'rebased-s2',
    candidateShas: ['s1-red'],
    isCleanRebase: () => true,
    checkRunsOf: () => [{ name: 'check', conclusion: 'failure' }],
  });
  assert.deepEqual(redSource, { ok: false });
});

test('preflight --stamp-only stamps Lane trailer and exits 0 without running fast gate or pushing', () => {
  const root = makeTestTempDir('preflight-stamp-only-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const home = join(root, 'home');
  try {
    mkdirSync(bare, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', bare, work], { encoding: 'utf8' });
    const gitEnv = {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      HOME: home,
      STUB_LANE: localLane(work, home),
      GIT_AUTHOR_NAME: 'xiechimon',
      GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'xiechimon',
      GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
    };
    const git = (args) =>
      execFileSync('git', args, {
        cwd: work,
        encoding: 'utf8',
        env: gitEnv,
      }).trim();
    writeFileSync(join(work, 'base.txt'), 'base\n');
    git(['add', 'base.txt']);
    git(['commit', '--quiet', '-m', 'chore: base']);
    git(['push', '--quiet', '-u', 'origin', 'main']);

    git(['checkout', '--quiet', '-b', 'feat']);
    writeFileSync(join(work, 'feat.txt'), 'feat\n');
    git(['add', 'feat.txt']);
    git(['commit', '--quiet', '-m', 'feat: work']);

    const scriptPath = fileURLToPath(new URL('./preflight.mjs', import.meta.url));
    const res = spawnSync(process.execPath, [scriptPath, '--stamp-only'], {
      cwd: work,
      encoding: 'utf8',
      env: gitEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /stamped/i);
    const body = git(['log', '-1', '--format=%B']);
    assert.match(body, /^Lane: m-[0-9a-f]{8}\/work-[0-9a-f]{6}$/m);
    assert.equal(git(['ls-remote', 'origin', 'refs/heads/preflight/*']), '');
  } finally {
    releaseTestTempDir(root);
  }
});

test('waitForPreflightRun retries lookup failures and stops at its deadline without oversleeping', () => {
  assert.equal(PREFLIGHT_RUN_APPEARANCE_TIMEOUT_MS, 300_000);
  const run = { id: 1 };
  const logs = [];
  const immediate = waitForPreflightRun({
    readRun: () => run,
    sleep: () => assert.fail('an immediately visible run must not sleep'),
    now: () => 1_000,
    log: (message) => logs.push(message),
  });
  assert.deepEqual(immediate, { run, elapsedMs: 0 });
  assert.deepEqual(logs, ['[preflight] ci run appeared after 0.0s']);

  let now = 0;
  let calls = 0;
  const sleeps = [];
  const retried = waitForPreflightRun({
    readRun: () => {
      calls += 1;
      if (calls < 3) throw new Error('temporary gh failure');
      return run;
    },
    sleep: (seconds) => {
      sleeps.push(seconds);
      now += seconds * 1_000;
    },
    now: () => now,
    timeoutMs: 20_000,
    log: () => {},
  });
  assert.deepEqual(retried, { run, elapsedMs: 10_000 });
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [5, 5]);

  now = 0;
  calls = 0;
  sleeps.length = 0;
  const timedOut = waitForPreflightRun({
    readRun: () => {
      calls += 1;
      return null;
    },
    sleep: (seconds) => {
      sleeps.push(seconds);
      now += seconds * 1_000;
    },
    now: () => now,
    timeoutMs: 12_000,
    log: () => {},
  });
  assert.deepEqual(timedOut, { run: null, elapsedMs: 12_000 });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [5, 5, 2]);
});

test('preflight waits for a ci run that first appears on the thirteenth poll', () => {
  const root = makeTestTempDir('preflight-run-delay-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const pollsFile = join(root, 'run-polls');
  try {
    mkdirSync(bare, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', bare, work], { encoding: 'utf8' });
    const gitEnv = {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      HOME: home,
      STUB_LANE: localLane(work, home),
      PATH: `${bin}:${process.env.PATH}`,
      GIT_AUTHOR_NAME: 'xiechimon',
      GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'xiechimon',
      GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      CAIRN_PREFLIGHT_GATE_WRAPPER: '',
      CAIRN_HEAVY_SLOTS_DIR: join(root, 'slots'),
    };
    const git = (args) =>
      execFileSync('git', args, { cwd: work, encoding: 'utf8', env: gitEnv }).trim();
    mkdirSync(join(work, 'scripts/ops/landing'), { recursive: true });
    writeFileSync(join(work, 'scripts/ops/landing/preflight-fast-gate.mjs'), '');
    git(['add', 'scripts/ops/landing/preflight-fast-gate.mjs']);
    git(['commit', '--quiet', '-m', 'chore: base']);
    git(['push', '--quiet', '-u', 'origin', 'main']);
    git(['checkout', '--quiet', '-b', 'feat']);
    writeFileSync(join(work, 'fix.txt'), 'fix\n');
    git(['add', 'fix.txt']);
    git(['commit', '--quiet', '-m', 'fix: wait for delayed ci run']);

    writeFileSync(pollsFile, '0');
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args.find((arg) => arg.startsWith('repos/')) || '';
if (url.includes('status=') || url.includes('workflows/ci.yml/runs')) {
  console.log(JSON.stringify({ workflow_runs: [] }));
} else if (url.includes('head_sha=')) {
  const pollsFile = ${JSON.stringify(pollsFile)};
  const polls = Number(fs.readFileSync(pollsFile, 'utf8')) + 1;
  fs.writeFileSync(pollsFile, String(polls));
  const sha = (url.match(/head_sha=([0-9a-f]+)/) || [])[1] || '';
  const run = { id: 1, name: 'fix: delayed ci run', path: '.github/workflows/ci.yml', head_sha: sha, head_branch: 'preflight/' + process.env.STUB_LANE, status: 'completed', conclusion: 'success', html_url: 'https://example/run/1' };
  console.log(JSON.stringify({ workflow_runs: polls >= 13 ? [run] : [] }));
} else {
  console.log('{}');
}
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./preflight.mjs', import.meta.url))],
      { cwd: work, encoding: 'utf8', env: gitEnv },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(readFileSync(pollsFile, 'utf8'), '13');
    assert.match(result.stdout, /ci run appeared after \d+(?:\.\d+)?s/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('parsePreflightArgs parses --wait, --stamp-only, and validates --reason values', () => {
  assert.deepEqual(parsePreflightArgs(['--wait', '--reason', '  fix\nreview  items ']), {
    ok: true,
    wait: true,
    stampOnly: false,
    reason: 'fix review items',
  });
  assert.deepEqual(parsePreflightArgs(['--stamp-only', '--reason=batch findings']), {
    ok: true,
    wait: false,
    stampOnly: true,
    reason: 'batch findings',
  });
  assert.equal(parsePreflightArgs(['--reason']).ok, false);
  assert.equal(parsePreflightArgs(['--reason', '']).ok, false);
  assert.equal(parsePreflightArgs(['--reason', '--wait']).ok, false);
});

test('parsePreflightArgs rejects unknown flags instead of silently running the default flow', () => {
  for (const argv of [['--help'], ['--bogus'], ['--wait', '--bogus'], ['positional']]) {
    const parsed = parsePreflightArgs(argv);
    assert.equal(parsed.ok, false, `expected ${JSON.stringify(argv)} to be rejected`);
    assert.match(parsed.error, /unknown argument/i);
  }
});

test('evaluateRoundGuard stops every third judged round, red or green, until a --reason is given', () => {
  const twoGreens = [
    { sha: '111', conclusion: 'success' },
    { sha: '222', conclusion: 'success' },
  ];
  assert.equal(
    evaluateRoundGuard({
      priorEntries: [],
      sha: '111',
      reason: null,
      lane: 'm-1/wt',
      taskBranch: 'feat',
      previousConclusion: null,
    }).ok,
    true,
  );
  assert.equal(
    evaluateRoundGuard({
      priorEntries: [{ sha: '111', conclusion: 'success' }],
      sha: '222',
      reason: null,
      lane: 'm-1/wt',
      taskBranch: 'feat',
      previousConclusion: 'success',
    }).ok,
    true,
  );
  assert.equal(
    evaluateRoundGuard({
      priorEntries: twoGreens,
      sha: '222',
      reason: null,
      lane: 'm-1/wt',
      taskBranch: 'feat',
      previousConclusion: 'success',
    }).sameSha,
    true,
  );
  for (const prior of [
    [
      { sha: '111', conclusion: 'success' },
      { sha: '222', conclusion: 'failure' },
    ],
    [
      { sha: '111', conclusion: 'fast-gate-failure' },
      { sha: '222', conclusion: 'fast-gate-failure' },
    ],
  ]) {
    const stopped = evaluateRoundGuard({
      priorEntries: prior,
      sha: '333',
      reason: null,
      lane: 'm-1/wt',
      taskBranch: 'feat',
      previousConclusion: prior[1].conclusion,
    });
    assert.equal(stopped.ok, false);
    assert.match(stopped.error, /停下/);
  }
  const blocked = evaluateRoundGuard({
    priorEntries: twoGreens,
    sha: '333',
    reason: null,
    lane: 'm-1/wt',
    taskBranch: 'feat',
    previousConclusion: 'success',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.round, 3);
  assert.match(blocked.error, /停下/);
  assert.match(blocked.error, /--reason/);
  const allowed = evaluateRoundGuard({
    priorEntries: twoGreens,
    sha: '333',
    reason: 'batch review fixes',
    lane: 'm-1/wt',
    taskBranch: 'feat',
    previousConclusion: 'success',
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.round, 3);
});

test('upsertPreflightReason sets and updates Preflight-Reason trailer cleanly', () => {
  const first = upsertPreflightReason('fix(a): one\n\nLane: m-1/wt\n', 'batch review fixes');
  assert.equal(first, 'fix(a): one\n\nLane: m-1/wt\nPreflight-Reason: batch review fixes\n');
  const updated = upsertPreflightReason(first, 're-run after final batch');
  assert.equal(
    updated,
    'fix(a): one\n\nLane: m-1/wt\nPreflight-Reason: re-run after final batch\n',
  );
  const noTrailers = upsertPreflightReason('fix(a): bare subject\n', 'first reason');
  assert.equal(noTrailers, 'fix(a): bare subject\n\nPreflight-Reason: first reason\n');
});

test('ci workflow exposes Preflight-Reason in run-name for preflight pushes without renaming workflow', () => {
  const ci = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../.github/workflows/ci.yml'),
    'utf8',
  );
  assert.match(ci, /^name: ci$/m);
  assert.match(
    ci,
    /^run-name: \$\{\{[\s\S]*refs\/heads\/preflight\/[\s\S]*Preflight-Reason:[\s\S]*\|\| '' \}\}$/m,
  );
});

test('preflight CLI enforces --reason on 3rd green rerun for same lane+branch and resets per branch', () => {
  const root = makeTestTempDir('preflight-reason-cli-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const gateLog = join(root, 'gate-runs');
  try {
    mkdirSync(bare, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', bare, work], { encoding: 'utf8' });
    const gitEnv = {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      HOME: home,
      STUB_LANE: localLane(work, home),
      PATH: `${bin}:${process.env.PATH}`,
      GIT_AUTHOR_NAME: 'xiechimon',
      GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'xiechimon',
      GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      CAIRN_PREFLIGHT_GATE_WRAPPER: '',
      CAIRN_HEAVY_SLOTS_DIR: join(root, 'slots'),
    };
    const git = (args) =>
      execFileSync('git', args, { cwd: work, encoding: 'utf8', env: gitEnv }).trim();
    mkdirSync(join(work, 'scripts/ops/landing'), { recursive: true });
    writeFileSync(
      join(work, 'scripts/ops/landing/preflight-fast-gate.mjs'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(gateLog)}, (process.env.CAIRN_PREFLIGHT_GATE_WRAPPER ? 'host' : 'local') + '\\n');\nprocess.exit(process.env.CAIRN_PREFLIGHT_GATE_WRAPPER ? 255 : Number(process.env.STUB_GATE_EXIT ?? 0));\n`,
    );
    git(['add', 'scripts/ops/landing/preflight-fast-gate.mjs']);
    git(['commit', '--quiet', '-m', 'chore: base']);
    git(['push', '--quiet', '-u', 'origin', 'main']);

    const runsFile = join(root, 'gh-runs.json');
    writeFileSync(runsFile, '[]');
    const ghStub = join(bin, 'gh');
    writeFileSync(
      ghStub,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const branch = 'preflight/' + process.env.STUB_LANE;
const runsFile = ${JSON.stringify(runsFile)};
const runs = JSON.parse(fs.readFileSync(runsFile, 'utf8'));
const apiUrl = args.find((a) => a.startsWith('repos/')) || '';
if (apiUrl.includes('status=')) {
  console.log(JSON.stringify({ workflow_runs: [] }));
} else if (apiUrl.includes('head_sha=')) {
  const sha = (apiUrl.match(/head_sha=([0-9a-f]+)/) || [])[1] || '';
  const conclusion = process.env.STUB_CONCLUSION || 'success';
  const entry = { id: 100 + runs.length, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha, head_branch: branch, status: 'completed', conclusion, html_url: 'https://example/run/' + (100 + runs.length) };
  runs.unshift(entry);
  fs.writeFileSync(runsFile, JSON.stringify(runs));
  console.log(JSON.stringify({ workflow_runs: [entry] }));
} else if (apiUrl.includes('workflows/ci.yml/runs')) {
  console.log(JSON.stringify({ workflow_runs: runs }));
} else {
  console.log('{}');
}
`,
      { mode: 0o755 },
    );

    const scriptPath = fileURLToPath(new URL('./preflight.mjs', import.meta.url));
    const runCli = (extraArgs = [], extraEnv = {}) =>
      spawnSync(process.execPath, [scriptPath, ...extraArgs], {
        cwd: work,
        encoding: 'utf8',
        env: { ...gitEnv, ...extraEnv },
      });

    git(['checkout', '--quiet', '-b', 'task-1']);
    writeFileSync(join(work, 'f1.txt'), '1\n');
    git(['add', 'f1.txt']);
    git(['commit', '--quiet', '-m', 'fix: round 1']);
    const r1 = runCli();
    assert.equal(r1.status, 0, r1.stderr);

    writeFileSync(join(work, 'f2.txt'), '2\n');
    git(['add', 'f2.txt']);
    git(['commit', '--quiet', '-m', 'fix: round 2']);
    const r2 = runCli();
    assert.equal(r2.status, 0, r2.stderr);

    writeFileSync(join(work, 'f3.txt'), '3\n');
    git(['add', 'f3.txt']);
    git(['commit', '--quiet', '-m', 'fix: round 3']);
    const sha3Before = git(['rev-parse', 'HEAD']);
    const gateCountBefore = readFileSync(gateLog, 'utf8').trim().split('\n').length;
    const r3Blocked = runCli();
    assert.notEqual(r3Blocked.status, 0, '3rd green rerun without --reason must refuse');
    assert.match(r3Blocked.stderr, /停下/);
    assert.equal(readFileSync(gateLog, 'utf8').trim().split('\n').length, gateCountBefore);
    const lane = localLane(work, home);
    assert.notEqual(git(['ls-remote', 'origin', preflightRef(lane)]).split(/\s+/)[0], sha3Before);

    const r3Allowed = runCli(['--reason', '修评审发现的归档属主']);
    assert.equal(r3Allowed.status, 0, r3Allowed.stderr);
    const sha3After = git(['rev-parse', 'HEAD']);
    assert.equal(git(['ls-remote', 'origin', preflightRef(lane)]).split(/\s+/)[0], sha3After);
    assert.match(git(['log', '-1', '--format=%B']), /^Preflight-Reason: 修评审发现的归档属主$/m);

    const r3RestampSame = runCli(['--stamp-only', '--reason', '修评审发现的归档属主']);
    assert.equal(r3RestampSame.status, 0, r3RestampSame.stderr);
    assert.equal(
      git(['rev-parse', 'HEAD']),
      sha3After,
      'restamping the same --reason must not change the reviewed HEAD SHA',
    );

    git(['checkout', '--quiet', '-b', 'task-2', 'origin/main']);
    writeFileSync(join(work, 't2.txt'), 't2\n');
    git(['add', 't2.txt']);
    git(['commit', '--quiet', '-m', 'fix: new task branch']);
    const rOtherBranch = runCli();
    assert.equal(rOtherBranch.status, 0, rOtherBranch.stderr);

    writeFileSync(join(work, 't2b.txt'), 't2b\n');
    git(['add', 't2b.txt']);
    git(['commit', '--quiet', '-m', 'fix: branch red round 2']);
    const rBranchRed = runCli([], { STUB_CONCLUSION: 'failure' });
    assert.equal(rBranchRed.status, 0, rBranchRed.stderr);

    const redSha = git(['rev-parse', 'HEAD']);
    const currentRuns = JSON.parse(readFileSync(runsFile, 'utf8')).filter(
      (entry) => entry.head_sha !== redSha,
    );
    currentRuns.unshift({
      id: 999,
      name: 'ci',
      path: '.github/workflows/ci.yml',
      head_sha: '0'.repeat(40),
      head_branch: `preflight/${lane}`,
      status: 'completed',
      conclusion: 'success',
      html_url: 'https://example/run/999',
    });
    writeFileSync(runsFile, JSON.stringify(currentRuns));
    writeFileSync(join(work, 't2c.txt'), 't2c\n');
    git(['add', 't2c.txt']);
    git(['commit', '--quiet', '-m', 'fix: retry red without reason']);
    const rAfterRed = runCli();
    assert.notEqual(rAfterRed.status, 0, 'a third round after a red run stops too');
    assert.match(rAfterRed.stderr, /停下/);

    git(['checkout', '--quiet', '-b', 'task-3', 'origin/main']);
    writeFileSync(join(work, 't3.txt'), 't3\n');
    git(['add', 't3.txt']);
    git(['commit', '--quiet', '-m', 'fix: local red round 1']);
    const rLocalRed = runCli([], { STUB_GATE_EXIT: '1' });
    assert.notEqual(rLocalRed.status, 0);
    const rLocalRedAgain = runCli([], { STUB_GATE_EXIT: '1' });
    assert.notEqual(rLocalRedAgain.status, 0);
    assert.doesNotMatch(rLocalRedAgain.stderr, /停下/, 'an unchanged HEAD is the same round');
    writeFileSync(join(work, 't3b.txt'), 't3b\n');
    git(['add', 't3b.txt']);
    git(['commit', '--quiet', '-m', 'fix: round 2']);
    assert.equal(runCli().status, 0);
    writeFileSync(join(work, 't3c.txt'), 't3c\n');
    git(['add', 't3c.txt']);
    git(['commit', '--quiet', '-m', 'fix: round 3']);
    const rThirdAfterLocal = runCli();
    assert.notEqual(rThirdAfterLocal.status, 0, 'a local fast-gate red counts as a round');
    assert.match(rThirdAfterLocal.stderr, /停下/);

    git(['checkout', '--quiet', '-b', 'task-4', 'origin/main']);
    writeFileSync(join(work, 't4.txt'), 't4\n');
    git(['add', 't4.txt']);
    git(['commit', '--quiet', '-m', 'fix: the test host is gone']);
    writeFileSync(gateLog, '');
    const rHostGone = runCli([], { CAIRN_PREFLIGHT_GATE_WRAPPER: 'lost-host --' });
    assert.equal(rHostGone.status, 0, rHostGone.stderr);
    assert.match(rHostGone.stderr, /running the same fast gate on this machine/);
    assert.deepEqual(readFileSync(gateLog, 'utf8').trim().split('\n'), ['host', 'local']);
  } finally {
    releaseTestTempDir(root);
  }
});

test('push-queue --wait --reason arms the post-reason SHA once while checks stay pending', () => {
  const root = makeTestTempDir('push-queue-reason-wait-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const gateLog = join(root, 'gate-runs');
  const checkCalls = join(root, 'check-calls');
  try {
    mkdirSync(bare, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', bare, work], { encoding: 'utf8' });
    const gitEnv = {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      HOME: home,
      STUB_LANE: localLane(work, home),
      PATH: `${bin}:${process.env.PATH}`,
      GIT_AUTHOR_NAME: 'xiechimon',
      GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'xiechimon',
      GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      CAIRN_PREFLIGHT_GATE_WRAPPER: '',
      CAIRN_HEAVY_SLOTS_DIR: join(root, 'slots'),
      PUSH_QUEUE_POLL_SECONDS: '0.05',
      PUSH_QUEUE_WAIT_MINUTES: '2',
    };
    const git = (args) =>
      execFileSync('git', args, { cwd: work, encoding: 'utf8', env: gitEnv }).trim();
    mkdirSync(join(work, 'scripts/ops/landing'), { recursive: true });
    writeFileSync(
      join(work, 'scripts/ops/landing/preflight-fast-gate.mjs'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(gateLog)}, '1\\n');\n`,
    );
    git(['add', 'scripts/ops/landing/preflight-fast-gate.mjs']);
    git(['commit', '--quiet', '-m', 'chore: base']);
    git(['push', '--quiet', '-u', 'origin', 'main']);

    writeFileSync(checkCalls, '0');
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const branch = 'preflight/' + process.env.STUB_LANE;
const apiUrl = args.find((a) => a.startsWith('repos/')) || '';
const gitOut = (...a) => require('node:child_process').execFileSync('git', a, { encoding: 'utf8' }).trim();
if (apiUrl.includes('status=')) {
  console.log(JSON.stringify({ workflow_runs: [] }));
} else if (apiUrl.includes('/check-runs')) {
  const n = Number(fs.readFileSync(${JSON.stringify(checkCalls)}, 'utf8').trim()) + 1;
  fs.writeFileSync(${JSON.stringify(checkCalls)}, String(n));
  const sha = apiUrl.match(/commits\\/([0-9a-f]+)/)?.[1] || '';
  const pushed = gitOut('ls-remote', 'origin', 'refs/heads/' + branch).split(/\\s+/)[0];
  const ready = sha && pushed === sha && n >= 3;
  const check_runs = ready
    ? ['check'].map((name) => ({ name, conclusion: 'success' }))
    : pushed === sha
      ? [{ name: 'check', conclusion: null }]
      : [];
  console.log(JSON.stringify([{ check_runs }]));
} else if (apiUrl.includes('head_sha=')) {
  const sha = (apiUrl.match(/head_sha=([0-9a-f]+)/) || [])[1] || '';
  console.log(JSON.stringify({ workflow_runs: [{ id: 101, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha, head_branch: branch, status: 'completed', conclusion: 'success', html_url: 'https://example/run/101' }] }));
} else {
  console.log('{}');
}
`,
      { mode: 0o755 },
    );

    git(['checkout', '--quiet', '-b', 'feat']);
    writeFileSync(join(work, 'a.txt'), 'a\n');
    git(['add', 'a.txt']);
    git(['commit', '--quiet', '-m', 'fix: pending arm check']);

    const pqPath = fileURLToPath(new URL('./push-queue.mjs', import.meta.url));
    const waited = spawnSync(
      process.execPath,
      [pqPath, '--wait', '--reason', 'batch pending check'],
      { cwd: work, encoding: 'utf8', env: gitEnv },
    );
    assert.equal(waited.status, 0, `${waited.stdout}\n${waited.stderr}`);
    assert.equal(
      readFileSync(gateLog, 'utf8').trim().split('\n').length,
      1,
      'push-queue --wait --reason must arm child preflight once and wait instead of re-arming',
    );
    assert.equal(
      git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0],
      git(['rev-parse', 'HEAD']),
    );
  } finally {
    releaseTestTempDir(root);
  }
});

test('push-queue runs secret-scan before landing a rebase-only head whose commit body changed', () => {
  const root = makeTestTempDir('push-queue-rebase-scan-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'wt');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  try {
    mkdirSync(bare, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      STUB_LANE: localLane(work, home),
      GIT_AUTHOR_NAME: 'xiechimon',
      GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'xiechimon',
      GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
    };
    const git = (args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env }).trim();
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', bare, work], { encoding: 'utf8' });
    writeFileSync(join(work, 'base.txt'), 'base\n');
    git(['add', 'base.txt']);
    git(['commit', '-qm', 'chore: base']);
    git(['push', '-qu', 'origin', 'main']);

    git(['checkout', '-qb', 'feat']);
    writeFileSync(join(work, 'feat.txt'), 'feat\n');
    git(['add', 'feat.txt']);
    git(['commit', '-qm', 'feat: work']);

    const stampOut = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./preflight.mjs', import.meta.url)), '--stamp-only'],
      { cwd: work, encoding: 'utf8', env },
    );
    assert.equal(stampOut.status, 0, stampOut.stderr);
    const testedSha = git(['rev-parse', 'HEAD']);
    const lane = localLane(work, home);
    git(['push', '-q', 'origin', `${testedSha}:refs/heads/preflight/${lane}`]);

    git(['commit', '--quiet', '--amend', '-m', `feat: work\n\nAmended body\n\nLane: ${lane}`]);
    writeFileSync(
      join(bin, 'gitleaks'),
      '#!/bin/sh\ncat > /dev/null\necho "WRN leaks found: 1" >&2\nexit 1\n',
    );
    chmodSync(join(bin, 'gitleaks'), 0o755);
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
if (args.includes('/check-runs')) {
  const runs = args.includes('${testedSha}')
    ? ['check'].map((name) => ({ name, conclusion: 'success' }))
    : [];
  console.log(JSON.stringify([{ check_runs: runs }]));
} else {
  console.log(JSON.stringify({ workflow_runs: [{ head_sha: '${testedSha}' }] }));
}
`,
    );
    chmodSync(join(bin, 'gh'), 0o755);

    const push = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./push-queue.mjs', import.meta.url))],
      { cwd: work, encoding: 'utf8', env },
    );
    assert.notEqual(push.status, 0);
    assert.match(push.stderr, /rotate it first/);
    assert.equal(
      git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0],
      git(['rev-parse', 'main']),
    );
  } finally {
    releaseTestTempDir(root);
  }
});

function landingRepo(prefix) {
  const root = makeTestTempDir(prefix);
  const bare = join(root, 'origin.git');
  const work = join(root, 'wt');
  const other = join(root, 'other');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const statuses = join(root, 'statuses');
  for (const dir of [bare, bin, home]) mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    NODE_TEST_CONTEXT: undefined,
    PUSH_QUEUE_REEXEC: undefined,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    STUB_LANE: localLane(work, home),
    GIT_AUTHOR_NAME: 'xiechimon',
    GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'xiechimon',
    GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
  };
  const gitIn = (cwd) => (args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
  execFileSync('git', ['clone', '-q', bare, work], { encoding: 'utf8' });
  const git = gitIn(work);
  writeFileSync(join(work, 'base.txt'), 'base\n');
  mkdirSync(join(work, 'scripts'));
  for (const gate of WHOLE_REPO_GATES) {
    const gatePath = join(work, gate.command[1]);
    mkdirSync(dirname(gatePath), { recursive: true });
    writeFileSync(
      gatePath,
      "import { existsSync } from 'node:fs';\nprocess.exit(existsSync('feat.txt') && existsSync('skew.txt') ? 1 : 0);\n",
    );
  }
  git(['add', 'base.txt', 'scripts']);
  git(['commit', '-qm', 'chore: base']);
  git(['push', '-qu', 'origin', 'main']);
  execFileSync('git', ['clone', '-q', bare, other], { encoding: 'utf8' });
  writeFileSync(join(bin, 'gitleaks'), '#!/bin/sh\ncat > /dev/null\nexit 0\n');
  chmodSync(join(bin, 'gitleaks'), 0o755);
  writeFileSync(statuses, '');
  const stubGh = (greenShas) => {
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const joined = args.join(' ');
const green = ${JSON.stringify(greenShas)};
if (joined.includes('/statuses/')) {
  fs.appendFileSync(${JSON.stringify(statuses)}, joined + '\\n');
  console.log('{}');
} else if (joined.includes('/check-runs')) {
  const sha = joined.match(/commits\\/([0-9a-f]+)\\/check-runs/)[1];
  const runs = green.includes(sha)
    ? ['check'].map((name) => ({ name, conclusion: 'success' }))
    : [];
  console.log(JSON.stringify([{ check_runs: runs }]));
} else {
  console.log(JSON.stringify({ workflow_runs: green.map((head_sha) => ({ head_sha })) }));
}
`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
  };
  const stampAndPreflightRef = () => {
    const stamp = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./preflight.mjs', import.meta.url)), '--stamp-only'],
      { cwd: work, encoding: 'utf8', env },
    );
    assert.equal(stamp.status, 0, stamp.stderr);
    const tested = git(['rev-parse', 'HEAD']);
    const lane = localLane(work, home);
    git(['push', '-q', 'origin', `${tested}:refs/heads/preflight/${lane}`]);
    return tested;
  };
  const landOther = (file, text) => {
    const otherGit = gitIn(other);
    otherGit(['pull', '-q', 'origin', 'main']);
    writeFileSync(join(other, file), text);
    otherGit(['add', file]);
    otherGit(['commit', '-qm', `fix: other lane changes ${file}`]);
    otherGit(['push', '-q', 'origin', 'HEAD:main']);
  };
  const pushQueue = () =>
    spawnSync(process.execPath, [fileURLToPath(new URL('./push-queue.mjs', import.meta.url))], {
      cwd: work,
      encoding: 'utf8',
      env,
    });
  const remote = (ref) => git(['ls-remote', 'origin', ref]).split(/\s+/)[0] ?? '';
  return { root, work, git, stubGh, stampAndPreflightRef, landOther, pushQueue, remote, statuses };
}

test('a green head on top of main lands on main directly, with no queue ref', () => {
  const repo = landingRepo('push-queue-direct-');
  try {
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'feat.txt'), 'feat\n');
    repo.git(['add', 'feat.txt']);
    repo.git(['commit', '-qm', 'fix: work']);
    const tested = repo.stampAndPreflightRef();
    repo.stubGh([tested]);
    const landed = repo.pushQueue();
    assert.equal(landed.status, 0, `${landed.stdout}${landed.stderr}`);
    assert.equal(repo.remote('refs/heads/main'), tested);
    assert.equal(
      repo.git(['ls-remote', 'origin', 'refs/heads/enqueue/*', 'refs/heads/land/*']),
      '',
    );
    assert.equal(readFileSync(repo.statuses, 'utf8'), '');
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a green head behind main is rebased, marked green by reuse on its new sha, and lands', () => {
  const repo = landingRepo('push-queue-reuse-');
  try {
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'feat.txt'), 'feat\n');
    repo.git(['add', 'feat.txt']);
    repo.git(['commit', '-qm', 'fix: work']);
    const tested = repo.stampAndPreflightRef();
    repo.stubGh([tested]);
    repo.landOther('other.txt', 'other\n');
    const otherTip = repo.remote('refs/heads/main');
    const landed = repo.pushQueue();
    assert.equal(landed.status, 0, `${landed.stdout}${landed.stderr}`);
    const head = repo.git(['rev-parse', 'HEAD']);
    assert.notEqual(head, tested);
    assert.equal(repo.remote('refs/heads/main'), head);
    assert.equal(repo.git(['rev-parse', 'HEAD~1']), otherTip);
    const posted = readFileSync(repo.statuses, 'utf8').trim().split('\n');
    assert.deepEqual(
      posted.map((line) => /context=([\w-]+)/.exec(line)[1]),
      ['check'],
    );
    for (const line of posted) {
      assert.match(line, new RegExp(`statuses/${head}`));
      assert.match(line, new RegExp(`green ${tested.slice(0, 9)}`));
    }
    assert.equal(repo.git(['ls-remote', 'origin', 'refs/heads/land/*']), '');
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a clean rebase that turns a whole-repo gate red is refused before any reuse status is posted', () => {
  const repo = landingRepo('push-queue-skew-');
  try {
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'feat.txt'), 'feat\n');
    repo.git(['add', 'feat.txt']);
    repo.git(['commit', '-qm', 'fix: work']);
    const tested = repo.stampAndPreflightRef();
    repo.stubGh([tested]);
    repo.landOther('skew.txt', 'skew\n');
    const before = repo.remote('refs/heads/main');
    const refused = repo.pushQueue();
    assert.equal(refused.status, 1, `${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /type-escape-ratchet is red[\s\S]*preflight\.mjs --wait/);
    assert.equal(repo.remote('refs/heads/main'), before);
    assert.equal(readFileSync(repo.statuses, 'utf8'), '');
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a head that conflicts with main is not landed and is sent back to preflight', () => {
  const repo = landingRepo('push-queue-conflict-');
  try {
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'base.txt'), 'mine\n');
    repo.git(['commit', '-qam', 'fix: mine']);
    const tested = repo.stampAndPreflightRef();
    repo.stubGh([tested]);
    repo.landOther('base.txt', 'theirs\n');
    const before = repo.remote('refs/heads/main');
    const refused = repo.pushQueue();
    assert.equal(refused.status, 1, `${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /conflicts with origin\/main[\s\S]*preflight\.mjs --wait/);
    assert.equal(repo.remote('refs/heads/main'), before);
    assert.equal(repo.git(['rev-parse', 'HEAD']), tested);
    assert.equal(repo.git(['status', '--porcelain']), '');
    assert.equal(readFileSync(repo.statuses, 'utf8'), '');
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('withPreflightAdmission serializes callers FIFO, releases on throw, and honours bypass/env policy', async () => {
  assert.deepEqual(PREFLIGHT_PUSH_POOL, {
    defaultCount: 1,
    dirName: 'preflight-push',
    label: 'preflight-queue',
  });

  const dir = makeTestTempDir('preflight-fifo-');
  const queueDir = join(dir, PREFLIGHT_PUSH_POOL.dirName);
  const env = { CAIRN_HEAVY_SLOTS_DIR: dir, CAIRN_HEAVY_GATE_BYPASS: '1' };
  const waitForTicketCount = async (expected) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const tickets = readdirSync(queueDir).filter((name) => name.startsWith('queue-'));
      if (tickets.length >= expected) return;
      if (Date.now() > deadline)
        throw new Error(`expected ${expected} queue tickets, saw ${tickets.length}`);
      await delay(20);
    }
  };
  try {
    let active = 0;
    let maxActive = 0;
    const order = [];
    let markEnteredA;
    const enteredA = new Promise((done) => {
      markEnteredA = done;
    });
    let releaseA;
    const holdA = new Promise((done) => {
      releaseA = done;
    });

    const pA = withPreflightAdmission({ env, log: () => {} }, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('A');
      markEnteredA();
      try {
        await holdA;
        throw new Error('slot A boom');
      } finally {
        active -= 1;
      }
    });
    await enteredA;

    const pB = withPreflightAdmission({ env, log: () => {} }, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('B');
      await delay(30);
      active -= 1;
      return 'ok-B';
    });
    await waitForTicketCount(1);

    const pC = withPreflightAdmission({ env, log: () => {} }, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('C');
      active -= 1;
      return 'ok-C';
    });
    await waitForTicketCount(2);

    const bypassRan = await withPreflightAdmission(
      { bypass: true, env, log: () => {} },
      async () => 'bypassed',
    );
    assert.equal(bypassRan, 'bypassed');
    assert.deepEqual(order, ['A']);

    releaseA();
    await assert.rejects(pA, /slot A boom/);
    assert.equal(await pB, 'ok-B');
    assert.equal(await pC, 'ok-C');
    assert.equal(maxActive, 1);
    assert.deepEqual(order, ['A', 'B', 'C']);

    let seenOpts = null;
    await withPreflightAdmission(
      {
        env: { CAIRN_HEAVY_GATE_BYPASS: '1', CAIRN_CPU_SATURATION_PERCENT: '90', CUSTOM_X: 'yes' },
        log: () => {},
        acquire: async (opts) => {
          seenOpts = opts;
          return { slot: 1, owner: process.pid, release() {} };
        },
      },
      async () => 'done',
    );
    assert.equal(seenOpts.pool, PREFLIGHT_PUSH_POOL);
    assert.equal(seenOpts.env.CAIRN_HEAVY_GATE_BYPASS, '');
    assert.equal(seenOpts.env.CAIRN_CPU_SATURATION_PERCENT, '0');
    assert.equal(seenOpts.env.CUSTOM_X, 'yes');
  } finally {
    releaseTestTempDir(dir);
  }
});

test('two CLI preflight processes hold FIFO lock across stale-id and moved-head visibility delays', async () => {
  const root = makeTestTempDir('preflight-cli-fifo-');
  const bare = join(root, 'origin.git');
  const wt1 = join(root, 'wt1');
  const wt2 = join(root, 'wt2');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const slotsDir = join(root, 'slots');
  const eventsFile = join(root, 'events.log');
  const readyFile = join(root, 'run-visible');
  try {
    mkdirSync(bare, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(eventsFile, '');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const baseEnv = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      GIT_AUTHOR_NAME: 'xiechimon',
      GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'xiechimon',
      GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      CAIRN_PREFLIGHT_GATE_WRAPPER: '',
      CAIRN_HEAVY_SLOTS_DIR: slotsDir,
    };
    const gitAt = (cwd, args) =>
      execFileSync(realGit, args, { cwd, encoding: 'utf8', env: baseEnv }).trim();
    execFileSync(realGit, ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync(realGit, ['clone', bare, wt1], { encoding: 'utf8' });
    mkdirSync(join(wt1, 'scripts/ops/landing'), { recursive: true });
    writeFileSync(join(wt1, 'scripts/ops/landing/preflight-fast-gate.mjs'), '');
    gitAt(wt1, ['add', 'scripts/ops/landing/preflight-fast-gate.mjs']);
    gitAt(wt1, ['commit', '-qm', 'chore: base']);
    gitAt(wt1, ['push', '-qu', 'origin', 'main']);
    execFileSync(realGit, ['clone', bare, wt2], { encoding: 'utf8' });

    gitAt(wt1, ['checkout', '-qb', 'lane1']);
    writeFileSync(join(wt1, 'f1.txt'), '1\n');
    gitAt(wt1, ['add', 'f1.txt']);
    gitAt(wt1, ['commit', '-qm', 'feat: wt1']);

    gitAt(wt2, ['checkout', '-qb', 'lane2']);
    writeFileSync(join(wt2, 'f2.txt'), '2\n');
    gitAt(wt2, ['add', 'f2.txt']);
    gitAt(wt2, ['commit', '-qm', 'feat: wt2']);

    const scriptPath = fileURLToPath(new URL('./preflight.mjs', import.meta.url));
    assert.equal(
      spawnSync(process.execPath, [scriptPath, '--stamp-only'], {
        cwd: wt1,
        encoding: 'utf8',
        env: baseEnv,
      }).status,
      0,
    );
    assert.equal(
      spawnSync(process.execPath, [scriptPath, '--stamp-only'], {
        cwd: wt2,
        encoding: 'utf8',
        env: baseEnv,
      }).status,
      0,
    );
    const sha1 = gitAt(wt1, ['rev-parse', 'HEAD']);
    const sha2 = gitAt(wt2, ['rev-parse', 'HEAD']);
    const ref1 = `preflight/${localLane(wt1, home)}`;
    const ref2 = `preflight/${localLane(wt2, home)}`;

    writeFileSync(
      join(bin, 'git'),
      `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const realGit = ${JSON.stringify(realGit)};
const res = spawnSync(realGit, args, { stdio: 'inherit' });
if (args[0] === 'push' && res.status === 0) {
  const tag = args.some((a) => a.includes('wt1')) ? 'wt1' : 'wt2';
  appendFileSync(${JSON.stringify(eventsFile)}, 'push:' + tag + '\\n');
  if (tag === 'wt1' && process.env.STUB_MOVE_WT1 === '1') {
    spawnSync(realGit, ['commit', '-q', '--allow-empty', '-m', 'moved after push'], { stdio: 'ignore' });
  }
}
process.exit(res.status ?? 1);
`,
      { mode: 0o755 },
    );

    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const { appendFileSync, existsSync } = require('node:fs');
const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith('repos/')) || '';
const sha1 = ${JSON.stringify(sha1)};
const sha2 = ${JSON.stringify(sha2)};
const ref1 = ${JSON.stringify(ref1)};
const ref2 = ${JSON.stringify(ref2)};
const staleRun = { id: 50, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha1, head_branch: ref1, status: 'completed', conclusion: 'failure', html_url: 'https://example/run/50' };
const newRun1 = { id: 201, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha1, head_branch: ref1, status: 'in_progress', html_url: 'https://example/run/201' };
const newRun2 = { id: 202, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha2, head_branch: ref2, status: 'in_progress', html_url: 'https://example/run/202' };
const visible = existsSync(${JSON.stringify(readyFile)});
if (url.includes('status=')) {
  console.log(JSON.stringify({ workflow_runs: visible ? [newRun1] : [] }));
} else if (url.includes('workflows/ci.yml/runs') && url.includes(encodeURIComponent(ref1))) {
  console.log(JSON.stringify({ workflow_runs: [staleRun] }));
} else if (url.includes('workflows/ci.yml/runs')) {
  console.log(JSON.stringify({ workflow_runs: [] }));
} else if (url.includes('head_sha=' + sha1)) {
  if (!visible) {
    appendFileSync(${JSON.stringify(eventsFile)}, 'miss:wt1\\n');
    console.log(JSON.stringify({ workflow_runs: [staleRun] }));
  } else {
    appendFileSync(${JSON.stringify(eventsFile)}, 'visible:wt1\\n');
    console.log(JSON.stringify({ workflow_runs: [staleRun, newRun1] }));
  }
} else if (url.includes('head_sha=' + sha2)) {
  appendFileSync(${JSON.stringify(eventsFile)}, 'visible:wt2\\n');
  console.log(JSON.stringify({ workflow_runs: [newRun2] }));
} else {
  console.log('{}');
}
`,
      { mode: 0o755 },
    );

    const runSpawned = (cwd, extraEnv = {}) => {
      const child = spawn(process.execPath, [scriptPath], {
        cwd,
        env: { ...baseEnv, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      const done = new Promise((resolve) => {
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });
      return { child, done };
    };

    const waitForEvent = async (needle) => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const text = readFileSync(eventsFile, 'utf8');
        if (text.includes(needle)) return text;
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${needle} in events:\n${text}`);
        }
        await delay(50);
      }
    };

    const p1 = runSpawned(wt1, { STUB_MOVE_WT1: '1' });
    await Promise.race([
      waitForEvent('miss:wt1'),
      p1.done.then((res) => {
        throw new Error(
          `wt1 exited early (${res.status}) before checking post-push run visibility:\n${res.stderr}`,
        );
      }),
    ]);

    const p2 = runSpawned(wt2);
    await delay(500);
    assert.doesNotMatch(
      readFileSync(eventsFile, 'utf8'),
      /push:wt2/,
      'wt2 must wait in FIFO lock while wt1 run is invisible even when wt1 HEAD moved after push',
    );
    assert.equal(gitAt(wt2, ['ls-remote', 'origin', `refs/heads/${ref2}`]), '');

    writeFileSync(readyFile, 'ok\n');
    const [r1, r2] = await Promise.all([p1.done, p2.done]);
    assert.equal(r1.status, 1);
    assert.match(r1.stderr, /HEAD moved/);
    assert.equal(r2.status, 0, r2.stderr);
    const events = readFileSync(eventsFile, 'utf8').trim().split('\n');
    assert.ok(events.indexOf('visible:wt1') !== -1);
    assert.ok(events.indexOf('visible:wt1') < events.indexOf('push:wt2'));
  } finally {
    releaseTestTempDir(root);
  }
});

test('extractCiFailedTestFiles extracts existing vitest, playwright, and node:test paths from CI logs', () => {
  const root = makeTestTempDir('ci-failed-log-parse-');
  try {
    for (const rel of [
      'apps/server/test/d121-owner-controls.test.ts',
      'apps/server/test/plan-handoff.test.ts',
      'apps/web/e2e/chief-home-questions.spec.ts',
      'apps/web/e2e/web-vitals-perf.spec.ts',
      'apps/web/e2e/providers-order.spec.ts',
      'scripts/ops/landing/push-queue.test.mjs',
      'scripts/ops/landing/preflight-fast-gate.test.mjs',
      'scripts/ops/landing/main-guard.test.mjs',
      'apps/web/test/ok.test.ts',
    ]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), 'export {};\n');
    }
    const sampleLog = [
      'vitest-light (5)\tTest\t2026-11-27T12:07:39Z  ✓ @cairn/web test/ok.test.ts (3 tests) 10ms',
      'vitest-light (5)\tTest\t2026-11-27T12:07:40Z \x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m @xiechimon/cairn test/d121-owner-controls.test.ts > no deadline',
      'vitest-light (5)\tTest\t2026-11-27T12:07:40Z ^[[41m^[[1m FAIL ^[[22m^[[49m ^[[30m^[[43m @xiechimon/cairn ^[[49m^[[39m test/plan-handoff.test.ts^[[2m > ^[[22mcase',
      'e2e (6)\tE2E\t2026-11-27T13:16:48Z   ✓  364 e2e/thread-pr-panel.spec.ts:303:1 › ok',
      'e2e (6)\tE2E\t2026-11-27T13:16:50Z   1) e2e/chief-home-questions.spec.ts:347:1 › at 375px each card sits',
      'e2e (2)\tE2E\t2026-11-27T13:06:50Z   1 failed',
      'e2e (2)\tE2E\t2026-11-27T13:06:50Z     e2e/providers-order.spec.ts:146:1 › A10: hovering',
      'e2e-affected (1)\tE2E\t2026-11-27T13:30:03Z flake ledger: unlisted Playwright spec file(s) went green on retry: apps/web/e2e/web-vitals-perf.spec.ts. Fix the flake',
      'check\tnode\t✖ failing tests:',
      'check\tnode\t',
      'check\tnode\ttest at scripts/ops/landing/preflight-fast-gate.test.mjs:1:76',
      'check\tnode\t✖ broken assertion (1ms)',
      'check\tnode\t  AssertionError [ERR_ASSERTION]: 1 !== 2',
      'check\tnode\t  ',
      'check\tnode\t  1 !== 2',
      'check\tnode\t',
      'check\tnode\ttest at scripts/ops/landing/main-guard.test.mjs:5:12',
      'check\tnode\t✖ scripts/ops/landing/push-queue.test.mjs (10ms)',
      'check\tnode\t    at /home/runner/work/cairn/cairn/apps/server/test/nonexistent.test.ts:1:1',
    ].join('\n');

    assert.deepEqual(extractCiFailedTestFiles(sampleLog, { cwd: root }), [
      'apps/server/test/d121-owner-controls.test.ts',
      'apps/server/test/plan-handoff.test.ts',
      'apps/web/e2e/chief-home-questions.spec.ts',
      'apps/web/e2e/providers-order.spec.ts',
      'apps/web/e2e/web-vitals-perf.spec.ts',
      'scripts/ops/landing/main-guard.test.mjs',
      'scripts/ops/landing/preflight-fast-gate.test.mjs',
      'scripts/ops/landing/push-queue.test.mjs',
    ]);
  } finally {
    releaseTestTempDir(root);
  }
});

test('preflight refuses to push when a test file from the branch previous red preflight still fails', () => {
  const root = makeTestTempDir('preflight-rerun-failed-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  try {
    mkdirSync(bare, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', bare, work], { encoding: 'utf8' });
    const gitEnv = {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      HOME: home,
      STUB_LANE: localLane(work, home),
      PATH: `${bin}:${process.env.PATH}`,
      GIT_AUTHOR_NAME: 'xiechimon',
      GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'xiechimon',
      GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
      CAIRN_PREFLIGHT_GATE_WRAPPER: '',
      CAIRN_HEAVY_SLOTS_DIR: join(root, 'slots'),
    };
    const git = (args) =>
      execFileSync('git', args, { cwd: work, encoding: 'utf8', env: gitEnv }).trim();
    mkdirSync(join(work, 'scripts/ops/landing'), { recursive: true });
    writeFileSync(
      join(work, 'scripts/ops/landing/preflight-fast-gate.mjs'),
      `import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--last-failed' && args[i + 1]) {
    const res = spawnSync(process.execPath, ['--test', args[i + 1]], { stdio: 'inherit' });
    if (res.status !== 0) process.exit(res.status ?? 1);
    i += 1;
  }
}
`,
    );
    writeFileSync(join(work, 'scripts/demo-flag.txt'), 'ok\n');
    writeFileSync(
      join(work, 'scripts/demo-fail.test.mjs'),
      `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
test('demo flag must be ok', () => {
  assert.equal(readFileSync('scripts/demo-flag.txt', 'utf8').trim(), 'ok');
});
`,
    );
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'chore: base']);
    git(['push', '--quiet', '-u', 'origin', 'main']);

    const runsFile = join(root, 'gh-runs.json');
    const logUnavailableFile = join(root, 'log-unavailable');
    writeFileSync(runsFile, '[]');
    writeFileSync(logUnavailableFile, 'wait\n');
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const branch = 'preflight/' + process.env.STUB_LANE;
const runsFile = ${JSON.stringify(runsFile)};
const runs = JSON.parse(fs.readFileSync(runsFile, 'utf8'));
const apiUrl = args.find((a) => a.startsWith('repos/')) || '';
if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) {
  if (fs.existsSync(${JSON.stringify(logUnavailableFile)})) {
    fs.unlinkSync(${JSON.stringify(logUnavailableFile)});
    process.exit(1);
  }
  console.log('check\\tnode\\t✖ failing tests:\\ncheck\\tnode\\t\\ncheck\\tnode\\ttest at scripts/demo-fail.test.mjs:5:3\\ncheck\\tnode\\t✖ demo flag must be ok (1ms)');
} else if (apiUrl.includes('status=')) {
  console.log(JSON.stringify({ workflow_runs: [] }));
} else if (apiUrl.includes('head_sha=')) {
  const sha = (apiUrl.match(/head_sha=([0-9a-f]+)/) || [])[1] || '';
  let entry = runs.find((r) => r.head_sha === sha);
  if (!entry) {
    const conclusion = process.env.STUB_CONCLUSION || 'success';
    entry = { id: 300 + runs.length, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha, head_branch: branch, status: 'completed', conclusion, html_url: 'https://example/run/' + (300 + runs.length) };
    runs.unshift(entry);
    fs.writeFileSync(runsFile, JSON.stringify(runs));
  }
  console.log(JSON.stringify({ workflow_runs: [entry] }));
} else if (apiUrl.includes('workflows/ci.yml/runs')) {
  console.log(JSON.stringify({ workflow_runs: runs }));
} else {
  console.log('{}');
}
`,
      { mode: 0o755 },
    );

    const scriptPath = fileURLToPath(new URL('./preflight.mjs', import.meta.url));
    const runCli = (extraArgs = [], extraEnv = {}) =>
      spawnSync(process.execPath, [scriptPath, ...extraArgs], {
        cwd: work,
        encoding: 'utf8',
        env: { ...gitEnv, ...extraEnv },
      });

    git(['checkout', '--quiet', '-b', 'feat-red']);
    writeFileSync(join(work, 'scripts/demo-flag.txt'), 'broken\n');
    git(['add', 'scripts/demo-flag.txt']);
    git(['commit', '--quiet', '-m', 'fix: broken change']);
    const r1 = runCli(['--wait'], { STUB_CONCLUSION: 'failure' });
    assert.equal(r1.status, 1);
    const lane = localLane(work, home);
    const sha1 = git(['rev-parse', 'HEAD']);
    assert.equal(git(['ls-remote', 'origin', preflightRef(lane)]).split(/\s+/)[0], sha1);

    writeFileSync(join(work, 'unrelated.txt'), 'noise\n');
    git(['add', 'unrelated.txt']);
    git(['commit', '--quiet', '-m', 'fix: unrelated commit without fixing flag']);
    const r2 = runCli();
    assert.notEqual(
      r2.status,
      0,
      `preflight must block pushing while previously failed test still fails\nr1.out=${r1.stdout}\nr1.err=${r1.stderr}\nr2.out=${r2.stdout}\nr2.err=${r2.stderr}`,
    );
    assert.equal(
      git(['ls-remote', 'origin', preflightRef(lane)]).split(/\s+/)[0],
      sha1,
      'broken commit must not be pushed to preflight ref',
    );

    writeFileSync(join(work, 'scripts/demo-flag.txt'), 'ok\n');
    git(['add', 'scripts/demo-flag.txt']);
    git(['commit', '--quiet', '-m', 'fix: restore ok flag']);
    assert.match(runCli().stderr, /停下/);
    const r3 = runCli(['--reason', 'the flag file is restored']);
    assert.equal(r3.status, 0, r3.stderr);
    const sha3 = git(['rev-parse', 'HEAD']);
    assert.equal(git(['ls-remote', 'origin', preflightRef(lane)]).split(/\s+/)[0], sha3);
  } finally {
    releaseTestTempDir(root);
  }
});

const SHA = 'a'.repeat(40);

const MAIN_TIP = 'b'.repeat(40);

const rulesetRefusal = (detail) =>
  `remote: error: GH013: Repository rule violations found for refs/heads/main.
remote: Review all repository rules at https://github.com/xiechimon/cairn/rules?ref=refs%2Fheads%2Fmain
remote:
remote: - ${detail}
remote:
 ! [remote rejected]     ${SHA} -> main (push declined due to repository rule violations)
error: failed to push some refs to 'https://github.com/xiechimon/cairn'
`;

const REAL_REFUSAL_DETAILS = [
  'Required status check "check" is expected.',
  'Required status check "check" is expected.',
  'Required status check "check" is expected.',
  'Required status check "check" has not succeeded.',
];

test('the GH013 ruleset check-lag refusal is the only retryable push failure', () => {
  for (const detail of REAL_REFUSAL_DETAILS) {
    assert.ok(isCheckLagRefusal(rulesetRefusal(detail)), detail);
  }
  assert.equal(
    isCheckLagRefusal(
      ` ! [rejected]        HEAD -> main (non-fast-forward)\nerror: failed to push some refs to 'https://github.com/xiechimon/cairn'\n`,
    ),
    false,
  );
  assert.equal(
    isCheckLagRefusal(
      `remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - Commits must have verified signatures.\n`,
    ),
    false,
  );
  assert.equal(isCheckLagRefusal(''), false);
});

const noop = () => {};
const stillHead = () => ({ mainTip: MAIN_TIP, landed: false });

const landing = ({ push, recheck = stillHead, sleep = noop, log = noop, ...options }) =>
  pushToMain({
    sha: SHA,
    mainTip: MAIN_TIP,
    push,
    recheck,
    sleep,
    log,
    baseSeconds: 0,
    ...options,
  });

const thrown = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('expected the push helper to throw');
};

test('a GH013 refusal followed by success lands the push', () => {
  let pushes = 0;
  const sleeps = [];
  let rechecks = 0;
  landing({
    push: () => {
      pushes += 1;
      return pushes === 1
        ? { status: 1, stderr: rulesetRefusal('Required status check "check" is expected.') }
        : { status: 0, stdout: '', stderr: '' };
    },
    recheck: () => {
      rechecks += 1;
      return stillHead();
    },
    sleep: (seconds) => sleeps.push(seconds),
  });
  assert.equal(pushes, 2);
  assert.equal(rechecks, 1);
  assert.equal(sleeps.length, 1);
});

test('a push refused because main moved asks the caller to rebase, without a retry', () => {
  let pushes = 0;
  let rechecks = 0;
  const outcome = landing({
    push: () => {
      pushes += 1;
      return {
        status: 1,
        stderr: ` ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs to 'https://github.com/xiechimon/cairn'\n`,
      };
    },
    recheck: () => {
      rechecks += 1;
      return stillHead();
    },
  });
  assert.deepEqual(outcome, { landed: false, mainMoved: true });
  assert.equal(pushes, 1);
  assert.equal(rechecks, 0);
});

test('a push failure that is neither main moving nor check lag fails once, with its real exit code', () => {
  let pushes = 0;
  const error = thrown(() =>
    landing({
      push: () => {
        pushes += 1;
        return { status: 128, stderr: 'fatal: unable to access the remote\n' };
      },
    }),
  );
  assert.equal(error.status, 128);
  assert.equal(pushes, 1);
});

test('a ruleset refusal that never clears gives up after the bounded attempts', () => {
  let pushes = 0;
  const error = thrown(() =>
    landing({
      attempts: 3,
      push: () => {
        pushes += 1;
        return { status: 1, stderr: rulesetRefusal('Required status check "check" is expected.') };
      },
    }),
  );
  assert.equal(error.status, 1);
  assert.equal(pushes, 3);
  assert.match(error.message, /GH013/);
});

test('a retry stops when main moved during the backoff and asks the caller to rebase', () => {
  let pushes = 0;
  const outcome = landing({
    push: () => {
      pushes += 1;
      return {
        status: 1,
        stderr: rulesetRefusal('Required status check "check" is expected.'),
      };
    },
    recheck: () => ({ mainTip: 'd'.repeat(40), landed: false }),
  });
  assert.deepEqual(outcome, { landed: false, mainMoved: true });
  assert.equal(pushes, 1);
});

test('main already containing the candidate during the backoff counts as landed', () => {
  let pushes = 0;
  landing({
    push: () => {
      pushes += 1;
      return { status: 1, stderr: rulesetRefusal('Required status check "check" is expected.') };
    },
    recheck: () => ({ mainTip: 'd'.repeat(40), landed: true }),
  });
  assert.equal(pushes, 1);
});

test('pollRunToCompletion reads one status per tick, tolerates blips, and gives up after repeated read failures', () => {
  const states = [
    { status: 'queued', conclusion: null },
    null,
    { status: 'in_progress', conclusion: null },
    { status: 'completed', conclusion: 'success' },
  ];
  const sleeps = [];
  let reads = 0;
  const done = pollRunToCompletion({
    readStatus: () => states[reads++],
    sleep: (seconds) => sleeps.push(seconds),
  });
  assert.deepEqual(done, { status: 'completed', conclusion: 'success' });
  assert.equal(reads, 4);
  assert.ok(
    RUN_POLL_SECONDS >= 5 && RUN_POLL_SECONDS <= 15,
    `RUN_POLL_SECONDS=${RUN_POLL_SECONDS} out of [5, 15]`,
  );
  assert.ok(
    (RUN_READ_FAILURES_MAX - 1) * RUN_POLL_SECONDS >= 100,
    'poll preserves >=100s transient API-blip tolerance window',
  );
  assert.deepEqual(sleeps, [RUN_POLL_SECONDS, RUN_POLL_SECONDS, RUN_POLL_SECONDS]);

  const dead = pollRunToCompletion({ readStatus: () => null, sleep: () => {} });
  assert.equal(dead, null);
});

test('no ops script waits on a run with gh run watch, which refetches annotations on every tick', () => {
  const offenders = readdirSync(import.meta.dirname)
    .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
    .filter((name) =>
      /['"]run['"],\s*['"]watch['"]/.test(readFileSync(join(import.meta.dirname, name), 'utf8')),
    );
  assert.deepEqual(offenders, []);
});

function withMergeRepo(body) {
  const dir = makeTestTempDir('linearize-');
  const bare = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  try {
    const git = (args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env }).trim();
    const commitFile = (name, text, message) => {
      writeFileSync(join(work, name), text);
      git(['add', name]);
      git(['commit', '-qm', message]);
    };
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', '-q', bare, work], { encoding: 'utf8' });
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@example.com']);
    commitFile('base.txt', 'base\n', 'chore: base');
    git(['push', '-qu', 'origin', 'main']);
    body({ git, commitFile, work });
  } finally {
    releaseTestTempDir(dir);
  }
}

test('linearizeOntoUpstream rebases a task that merged main into itself so no merge commit reaches main', () => {
  withMergeRepo(({ git, commitFile, work }) => {
    git(['checkout', '-qb', 'task']);
    commitFile('task.txt', 'task\n', 'feat: task');
    git(['checkout', '-q', 'main']);
    commitFile('main.txt', 'main\n', 'feat: main');
    git(['push', '-q', 'origin', 'main']);
    git(['checkout', '-q', 'task']);
    git(['merge', '--no-ff', '-q', '-m', 'Merge main into task', 'main']);
    commitFile('task2.txt', 'task2\n', 'feat: task follow-up');
    const treeBefore = git(['rev-parse', 'HEAD^{tree}']);
    assert.equal(git(['rev-list', '--merges', '--count', 'origin/main..HEAD']), '1');

    const result = linearizeOntoUpstream({ upstream: 'origin/main', cwd: work });

    assert.equal(result.ok, true);
    assert.equal(result.rebased, true);
    assert.equal(git(['rev-list', '--merges', '--count', 'origin/main..HEAD']), '0');
    assert.equal(git(['rev-list', '--count', 'origin/main..HEAD']), '2');
    assert.equal(git(['rev-parse', 'HEAD^{tree}']), treeBefore);
  });
});

test('linearizeOntoUpstream leaves a linear branch untouched', () => {
  withMergeRepo(({ git, commitFile, work }) => {
    commitFile('a.txt', 'a\n', 'feat: a');
    const head = git(['rev-parse', 'HEAD']);
    assert.deepEqual(linearizeOntoUpstream({ upstream: 'origin/main', cwd: work }), {
      ok: true,
      rebased: false,
      sha: head,
    });
  });
});

test('linearizeOntoUpstream refuses and restores the branch when the merge cannot be replayed', () => {
  withMergeRepo(({ git, commitFile, work }) => {
    git(['checkout', '-qb', 'task']);
    commitFile('base.txt', 'task\n', 'feat: task edits base');
    git(['checkout', '-q', 'main']);
    commitFile('base.txt', 'main\n', 'feat: main edits base');
    git(['push', '-q', 'origin', 'main']);
    git(['checkout', '-q', 'task']);
    spawnSync('git', ['merge', '--no-ff', '-q', 'main'], { cwd: work });
    writeFileSync(join(work, 'base.txt'), 'resolved\n');
    git(['add', 'base.txt']);
    git(['commit', '-qm', 'Merge main into task']);
    const head = git(['rev-parse', 'HEAD']);

    const result = linearizeOntoUpstream({ upstream: 'origin/main', cwd: work });

    assert.equal(result.ok, false);
    assert.equal(git(['rev-parse', 'HEAD']), head);
    assert.equal(git(['status', '--porcelain']), '');
  });
});

test('main changing scripts/ops after preflight started: the rebased head reruns the ops landing tests before landing', () => {
  const repo = landingRepo('push-queue-ops-moved-');
  try {
    mkdirSync(join(repo.work, 'scripts/ops/landing'), { recursive: true });
    for (const file of OPS_LANDING_TESTS) {
      writeFileSync(join(repo.work, file), 'process.exit(0);\n');
    }
    repo.git(['add', 'scripts/ops']);
    repo.git(['commit', '-qm', 'chore: ops tests']);
    repo.git(['push', '-q', 'origin', 'main']);
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'feat.txt'), 'feat\n');
    repo.git(['add', 'feat.txt']);
    repo.git(['commit', '-qm', 'fix: work']);
    const tested = repo.stampAndPreflightRef();
    repo.stubGh([tested]);
    repo.landOther(
      OPS_LANDING_TESTS[1],
      "import { existsSync } from 'node:fs';\nprocess.exit(existsSync('feat.txt') ? 1 : 0);\n",
    );
    const mainBefore = repo.remote('refs/heads/main');
    const refused = repo.pushQueue();
    assert.notEqual(refused.status, 0, `${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /ops-landing-tests is red/);
    assert.doesNotMatch(refused.stderr, /scripts\/ops is behind origin\/main/);
    assert.equal(repo.remote('refs/heads/main'), mainBefore);
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('main changing only outside scripts/ops leaves the ops landing tests out of the rebased head gate', () => {
  const repo = landingRepo('push-queue-ops-still-');
  try {
    mkdirSync(join(repo.work, 'scripts/ops/landing'), { recursive: true });
    for (const file of OPS_LANDING_TESTS) {
      writeFileSync(join(repo.work, file), 'process.exit(1);\n');
    }
    repo.git(['add', 'scripts/ops']);
    repo.git(['commit', '-qm', 'chore: ops tests']);
    repo.git(['push', '-q', 'origin', 'main']);
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'feat.txt'), 'feat\n');
    repo.git(['add', 'feat.txt']);
    repo.git(['commit', '-qm', 'fix: work']);
    const tested = repo.stampAndPreflightRef();
    repo.stubGh([tested]);
    repo.landOther('other.txt', 'other\n');
    const landed = repo.pushQueue();
    assert.equal(landed.status, 0, `${landed.stdout}${landed.stderr}`);
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a rebase that brings in new scripts/ops continues with the rebased push-queue', () => {
  const repo = landingRepo('push-queue-reexec-');
  try {
    mkdirSync(join(repo.work, 'scripts/ops/landing'), { recursive: true });
    writeFileSync(join(repo.work, 'scripts/ops/landing/push-queue.mjs'), 'process.exit(1);\n');
    repo.git(['add', 'scripts/ops']);
    repo.git(['commit', '-qm', 'chore: old queue']);
    repo.git(['push', '-q', 'origin', 'main']);
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'feat.txt'), 'feat\n');
    repo.git(['add', 'feat.txt']);
    repo.git(['commit', '-qm', 'fix: work']);
    const tested = repo.stampAndPreflightRef();
    repo.stubGh([tested]);
    const marker = join(repo.root, 'reexec-marker');
    repo.landOther(
      'scripts/ops/landing/push-queue.mjs',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, process.env.PUSH_QUEUE_REEXEC);\n`,
    );
    const run = repo.pushQueue();
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.equal(readFileSync(marker, 'utf8'), '1');
  } finally {
    releaseTestTempDir(repo.root);
  }
});

const PREFLIGHT_REF_GH_STUB = (runsFile) => `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const branch = 'preflight/' + process.env.STUB_LANE;
const runs = JSON.parse(fs.readFileSync(${JSON.stringify(runsFile)}, 'utf8'));
const apiUrl = args.find((a) => a.startsWith('repos/')) || '';
if (apiUrl.includes('/check-runs')) {
  console.log(JSON.stringify([{ check_runs: [{ name: 'check', conclusion: 'success' }] }]));
} else if (apiUrl.includes('status=')) {
  console.log(JSON.stringify({ workflow_runs: [] }));
} else if (apiUrl.includes('head_sha=')) {
  const sha = (apiUrl.match(/head_sha=([0-9a-f]+)/) || [])[1] || '';
  const entry = { id: 100 + runs.length, name: 'ci', path: '.github/workflows/ci.yml', head_sha: sha, head_branch: branch, status: 'completed', conclusion: process.env.STUB_CONCLUSION || 'success', html_url: 'https://example/run/' + (100 + runs.length) };
  runs.unshift(entry);
  fs.writeFileSync(${JSON.stringify(runsFile)}, JSON.stringify(runs));
  console.log(JSON.stringify({ workflow_runs: [entry] }));
} else if (apiUrl.includes('workflows/ci.yml/runs')) {
  console.log(JSON.stringify({ workflow_runs: runs }));
} else {
  console.log('{}');
}
`;

function repoWithPreflight() {
  const root = makeTestTempDir('preflight-ref-cleanup-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  for (const dir of [bare, bin, home]) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' });
  execFileSync('git', ['clone', bare, work], { encoding: 'utf8' });
  const env = {
    ...process.env,
    NODE_TEST_CONTEXT: undefined,
    HOME: home,
    STUB_LANE: localLane(work, home),
    PATH: `${bin}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'xiechimon',
    GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'xiechimon',
    GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
    CAIRN_PREFLIGHT_GATE_WRAPPER: '',
    CAIRN_HEAVY_SLOTS_DIR: join(root, 'slots'),
    PUSH_QUEUE_POLL_SECONDS: '0.05',
    PUSH_QUEUE_WAIT_MINUTES: '2',
  };
  const git = (args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env }).trim();
  mkdirSync(join(work, 'scripts/ops/landing'), { recursive: true });
  writeFileSync(join(work, 'scripts/ops/landing/preflight-fast-gate.mjs'), 'process.exit(0);\n');
  git(['add', 'scripts/ops/landing/preflight-fast-gate.mjs']);
  git(['commit', '--quiet', '-m', 'chore: base']);
  git(['push', '--quiet', '-u', 'origin', 'main']);
  const runsFile = join(root, 'gh-runs.json');
  writeFileSync(runsFile, '[]');
  writeFileSync(join(bin, 'gh'), PREFLIGHT_REF_GH_STUB(runsFile), { mode: 0o755 });
  const lane = localLane(work, home);
  const script = fileURLToPath(new URL('./preflight.mjs', import.meta.url));
  const preflight = (args = [], extraEnv = {}) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: work,
      encoding: 'utf8',
      env: { ...env, ...extraEnv },
    });
  const pushQueue = () =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./push-queue.mjs', import.meta.url)), '--wait'],
      {
        cwd: work,
        encoding: 'utf8',
        env,
      },
    );
  const commit = (name) => {
    writeFileSync(join(work, name), `${name}\n`);
    git(['add', name]);
    git(['commit', '--quiet', '-m', `fix: ${name}`]);
  };
  const laneRefOnOrigin = () => git(['ls-remote', 'origin', preflightRef(lane)]);
  return { root, bare, git, lane, preflight, pushQueue, commit, laneRefOnOrigin };
}

test('the lane preflight ref stays while the lane is red or waiting to land, and push-queue deletes it once the lane lands', () => {
  const r = repoWithPreflight();
  try {
    r.git(['checkout', '--quiet', '-b', 'task-red-then-green']);
    r.commit('red.txt');
    const red = r.preflight(['--wait'], { STUB_CONCLUSION: 'failure' });
    assert.equal(red.status, 1, red.stderr);
    assert.equal(r.laneRefOnOrigin().split(/\s+/)[0], r.git(['rev-parse', 'HEAD']));

    r.commit('green.txt');
    const green = r.preflight(['--wait']);
    assert.equal(green.status, 0, green.stderr);
    assert.equal(r.laneRefOnOrigin().split(/\s+/)[0], r.git(['rev-parse', 'HEAD']));

    const landed = r.pushQueue();
    assert.equal(landed.status, 0, `${landed.stdout}\n${landed.stderr}`);
    assert.equal(
      r.git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0],
      r.git(['rev-parse', 'HEAD']),
    );
    assert.equal(r.laneRefOnOrigin(), '');
  } finally {
    releaseTestTempDir(r.root);
  }
});

test('the next preflight pushes after another machine deleted the lane ref it last pushed', () => {
  const r = repoWithPreflight();
  try {
    r.git(['checkout', '--quiet', '-b', 'task-ref-deleted-elsewhere']);
    r.commit('first.txt');
    const first = r.preflight();
    assert.equal(first.status, 0, first.stderr);
    assert.notEqual(r.laneRefOnOrigin(), '');
    execFileSync('git', ['--git-dir', r.bare, 'update-ref', '-d', preflightRef(r.lane)]);

    r.commit('second.txt');
    const second = r.preflight();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(r.laneRefOnOrigin().split(/\s+/)[0], r.git(['rev-parse', 'HEAD']));
  } finally {
    releaseTestTempDir(r.root);
  }
});

const unchangedTipRun = (overrides = {}) => ({
  id: 7,
  path: '.github/workflows/ci.yml',
  head_sha: 'S',
  head_branch: 'preflight/mac/wt',
  html_url: 'https://example/run/7',
  status: 'completed',
  conclusion: 'failure',
  run_attempt: 1,
  ...overrides,
});

const reuseOnUnchangedTip = (existing, readRuns = () => existing) => {
  const requested = [];
  const result = reuseRunForUnchangedTip({
    existing,
    sha: 'S',
    ref: 'preflight/mac/wt',
    requestRerun: (runId) => {
      requested.push(runId);
      return true;
    },
    readRuns,
    sleep: () => {},
    log: () => {},
  });
  return { result, requested };
};

test('same SHA with a red previous run requests a rerun of that run and returns the new attempt', () => {
  const red = unchangedTipRun();
  const rerun = unchangedTipRun({ status: 'queued', conclusion: null, run_attempt: 2 });
  let reads = 0;
  const { result, requested } = reuseOnUnchangedTip([red], () => {
    reads += 1;
    return reads === 1 ? [red] : [rerun];
  });
  assert.deepEqual(requested, [7]);
  assert.deepEqual(result, { ok: true, run: rerun });
  assert.deepEqual(rerunFailedJobsArgs('o/r', 7), [
    'api',
    '--method',
    'POST',
    'repos/o/r/actions/runs/7/rerun-failed-jobs',
  ]);
});

test('same SHA with a green or running previous run reuses it and requests nothing', () => {
  const green = unchangedTipRun({ conclusion: 'success' });
  assert.deepEqual(reuseOnUnchangedTip([green]), {
    result: { ok: true, run: green },
    requested: [],
  });
  const running = unchangedTipRun({ status: 'in_progress', conclusion: null });
  assert.deepEqual(reuseOnUnchangedTip([running]), {
    result: { ok: true, run: running },
    requested: [],
  });
});

test('same SHA picks the newest run, and with no run for it the caller pushes as before', () => {
  const older = unchangedTipRun({ id: 3, conclusion: 'success' });
  const newer = unchangedTipRun({ id: 9, conclusion: 'failure' });
  assert.deepEqual(
    reuseOnUnchangedTip([older, newer], () => [{ ...newer, run_attempt: 2 }]).requested,
    [9],
  );
  assert.deepEqual(reuseOnUnchangedTip([unchangedTipRun({ head_sha: 'other' })]), {
    result: null,
    requested: [],
  });
});

test('a refused rerun request is reported instead of waiting for a run that never comes', () => {
  const result = reuseRunForUnchangedTip({
    existing: [unchangedTipRun()],
    sha: 'S',
    ref: 'preflight/mac/wt',
    requestRerun: () => false,
    readRuns: () => assert.fail('must not poll after a refused rerun'),
    sleep: () => {},
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /could not rerun/);
});

test('push-queue refuses a lane commit that changes no files', () => {
  const root = makeTestTempDir('push-queue-empty-');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    writeFileSync(join(root, 'a.txt'), '1');
    git('add', 'a.txt');
    git('commit', '-qm', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(join(root, 'a.txt'), '2');
    git('commit', '-qam', 'real change');
    assert.deepEqual(emptyCommitsAhead({ cwd: root }), []);
    git('commit', '-q', '--allow-empty', '-m', 'chore: rerun preflight CI');
    assert.deepEqual(emptyCommitsAhead({ cwd: root }), [git('rev-parse', 'HEAD')]);
  } finally {
    releaseTestTempDir(root);
  }
});
