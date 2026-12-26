import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import {
  emptyCommitsAhead,
  landThroughMergeQueue,
  laneName,
  linearizeOntoUpstream,
  localLane,
  machineLaneId,
  parseLandArgs,
  pullRequestBody,
  stampCommand,
  unownedCommits,
} from './land.mjs';

const MERGE_QUEUE_BYPASS = 'MERGE_QUEUE_BYPASS';
const MERGE_QUEUE_STUB = fileURLToPath(new URL('./merge-queue-gh-stub.cjs', import.meta.url));
const queueStubPreamble = ({ prs, bare }) =>
  `if (require(${JSON.stringify(MERGE_QUEUE_STUB)}).handle(process.argv.slice(2), { prs: ${JSON.stringify(prs)}, bare: ${JSON.stringify(bare)} })) process.exit(0);\n`;
const LAND = fileURLToPath(new URL('./land.mjs', import.meta.url));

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

function requireMergeQueue(bare) {
  const hook = join(bare, 'hooks', 'pre-receive');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(
    hook,
    `#!/bin/sh
while read old new ref; do
  if [ "$ref" = refs/heads/main ] && [ -z "$${MERGE_QUEUE_BYPASS}" ]; then
    echo "remote: error: GH013: Repository rule violations found for refs/heads/main." >&2
    echo "remote: - Changes must be made through the merge queue" >&2
    exit 1
  fi
done
`,
  );
  chmodSync(hook, 0o755);
}

function landingRepo(prefix) {
  const root = makeTestTempDir(prefix);
  const bare = join(root, 'origin.git');
  const work = join(root, 'wt');
  const other = join(root, 'other');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const prs = join(root, 'prs.jsonl');
  for (const dir of [bare, bin, home]) mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    NODE_TEST_CONTEXT: undefined,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    LAND_POLL_SECONDS: '0.01',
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
  mkdirSync(join(work, 'scripts/ops/landing'), { recursive: true });
  writeFileSync(join(work, 'scripts/ops/landing/revert-guard.mjs'), 'process.exit(0);\n');
  git(['add', 'base.txt', 'scripts']);
  git(['commit', '-qm', 'chore: base']);
  execFileSync('git', ['push', '-qu', 'origin', 'main'], { cwd: work, env });
  requireMergeQueue(bare);
  execFileSync('git', ['clone', '-q', bare, other], { encoding: 'utf8' });
  writeFileSync(join(bin, 'gitleaks'), '#!/bin/sh\ncat > /dev/null\nexit 0\n');
  chmodSync(join(bin, 'gitleaks'), 0o755);
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node\n${queueStubPreamble({ prs, bare })}console.log('{}');\n`,
    { mode: 0o755 },
  );
  const landOther = (file, text) => {
    const otherGit = gitIn(other);
    otherGit(['pull', '-q', 'origin', 'main']);
    writeFileSync(join(other, file), text);
    otherGit(['add', file]);
    otherGit(['commit', '-qm', `fix: other lane changes ${file}`]);
    execFileSync('git', ['push', '-q', 'origin', 'HEAD:main'], {
      cwd: other,
      encoding: 'utf8',
      env: { ...env, [MERGE_QUEUE_BYPASS]: '1' },
    });
  };
  const land = (extraEnv = {}, cliArgs = []) =>
    spawnSync(process.execPath, [LAND, ...cliArgs], {
      cwd: work,
      encoding: 'utf8',
      env: { ...env, ...extraEnv },
    });
  const remote = (ref) => git(['ls-remote', 'origin', ref]).split(/\s+/)[0] ?? '';
  const pullRequests = () =>
    existsSync(prs)
      ? readFileSync(prs, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const commitFeature = (message = 'fix: work', file = 'feat.txt') => {
    git(['checkout', '-qb', 'feat']);
    writeFileSync(join(work, file), 'feat\n');
    git(['add', file]);
    git(['commit', '-qm', message]);
  };
  return { root, work, git, landOther, land, remote, pullRequests, commitFeature };
}

test('a lane head lands through a pull request with no preflight run or evidence', () => {
  const repo = landingRepo('land-direct-');
  try {
    repo.commitFeature('fix: work\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>');
    const landed = repo.land();
    assert.equal(landed.status, 0, `${landed.stdout}${landed.stderr}`);
    const head = repo.git(['rev-parse', 'HEAD']);
    assert.equal(repo.remote('refs/heads/main'), head);
    assert.match(landed.stdout, new RegExp(`as ${head} \\(pull request #100\\)`));
    const [pr] = repo.pullRequests();
    assert.equal(pr.base, 'main');
    assert.equal(pr.head, `land/${head}`);
    assert.equal(pr.title, 'fix: work');
    assert.match(pr.body, /Co-Authored-By: Claude Opus 5\.5/);
    assert.match(pr.body, /Generated with \[Claude Code\]/);
    assert.equal(
      repo.git(['ls-remote', 'origin', 'refs/heads/land/*', 'refs/heads/preflight/*']),
      '',
    );
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('landing never pushes main itself: the merge-queue ruleset would refuse it', () => {
  const repo = landingRepo('land-ruleset-');
  try {
    repo.commitFeature();
    assert.throws(() => repo.git(['push', 'origin', 'HEAD:refs/heads/main']), /merge queue/);
    const landed = repo.land();
    assert.equal(landed.status, 0, `${landed.stdout}${landed.stderr}`);
    assert.doesNotMatch(landed.stderr, /GH013|merge queue/);
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a pull request that conflicts with main is reported at once although auto-merge stays on', () => {
  const repo = landingRepo('land-conflict-');
  try {
    repo.commitFeature();
    const stopped = repo.land({ STUB_CONFLICT: '1', LAND_WAIT_MINUTES: '0.02' });
    assert.equal(stopped.status, 1, `${stopped.stdout}${stopped.stderr}`);
    assert.match(stopped.stderr, /pull request #100 conflicts with main.*\/pull\/100/);
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a pull request that leaves the merge queue is reported with its link and is not retried', () => {
  const repo = landingRepo('land-kicked-');
  try {
    repo.commitFeature();
    const before = repo.remote('refs/heads/main');
    const kicked = repo.land({ STUB_QUEUE_KICKS: '1' });
    assert.equal(kicked.status, 1, `${kicked.stdout}${kicked.stderr}`);
    assert.match(kicked.stderr, /pull request #100 left the merge queue.*\/pull\/100/);
    assert.equal(repo.remote('refs/heads/main'), before);
    assert.equal(repo.pullRequests().length, 1);
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a head behind main is rebased onto it and lands as one pull request', () => {
  const repo = landingRepo('land-rebase-');
  try {
    repo.commitFeature();
    repo.landOther('other.txt', 'other\n');
    const otherTip = repo.remote('refs/heads/main');
    const landed = repo.land();
    assert.equal(landed.status, 0, `${landed.stdout}${landed.stderr}`);
    assert.equal(repo.git(['rev-parse', 'HEAD~1']), otherTip);
    assert.equal(repo.remote('refs/heads/main'), repo.git(['rev-parse', 'HEAD']));
    assert.equal(repo.pullRequests().length, 1);
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('a head that conflicts with main is not landed and is sent back to rebase', () => {
  const repo = landingRepo('land-conflict-');
  try {
    repo.git(['checkout', '-qb', 'feat']);
    writeFileSync(join(repo.work, 'base.txt'), 'mine\n');
    repo.git(['commit', '-qam', 'fix: mine\n\nLane: m-test/work']);
    repo.landOther('base.txt', 'theirs\n');
    const before = repo.remote('refs/heads/main');
    const refused = repo.land();
    assert.equal(refused.status, 1, `${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /conflicts with origin\/main[\s\S]*land\.mjs/);
    assert.equal(repo.remote('refs/heads/main'), before);
    assert.equal(repo.git(['status', '--porcelain']), '');
    assert.equal(repo.pullRequests().length, 0);
  } finally {
    releaseTestTempDir(repo.root);
  }
});

test('commits without an owner trailer are stamped with the machine lane before landing', () => {
  const repo = landingRepo('land-stamp-');
  try {
    repo.commitFeature();
    const landed = repo.land();
    assert.equal(landed.status, 0, `${landed.stdout}${landed.stderr}`);
    assert.match(repo.git(['log', '-1', '--format=%B']), /^Lane: m-[0-9a-f]{8}\//m);
    assert.match(repo.pullRequests()[0].body, /^Lane: m-[0-9a-f]{8}\//m);
  } finally {
    releaseTestTempDir(repo.root);
  }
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

test('land refuses a lane commit that changes no files', () => {
  const root = makeTestTempDir('land-empty-');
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

const EOF_ERROR = () =>
  new Error('Command failed: gh pr merge\nPost "https://api.github.com/graphql": EOF');

function queueRun({ mergeFailures = [], readFailures = [], deadline = Number.POSITIVE_INFINITY }) {
  const calls = { merge: 0, read: 0, sleeps: 0 };
  const result = () =>
    landThroughMergeQueue({
      repo: 'o/r',
      sha: 'a'.repeat(40),
      title: 't',
      body: 'b',
      git: () => '',
      ghText: () => {
        const failure = mergeFailures[calls.merge++];
        if (failure) throw failure;
        return '';
      },
      ghJson: (args) => {
        if (args[0] === 'pr') return [{ number: 7 }];
        const failure = readFailures[calls.read++];
        if (failure) throw failure;
        return {
          data: { repository: { pullRequest: { state: 'MERGED', mergeCommit: { oid: 'm' } } } },
        };
      },
      sleep: () => {
        calls.sleeps++;
      },
      pollSeconds: 1,
      deadline,
      now: () => calls.sleeps,
      log: () => {},
    });
  return { calls, result };
}

test('a dropped connection while queueing or waiting is tried again', () => {
  const { calls, result } = queueRun({
    mergeFailures: [EOF_ERROR()],
    readFailures: [EOF_ERROR(), EOF_ERROR()],
  });
  assert.deepEqual([result().landed, calls.merge, calls.read], [true, 2, 3]);
});

test('a refusal is not tried again, and a dropped connection stops at the deadline', () => {
  const refused = queueRun({ mergeFailures: [new Error('GraphQL: not mergeable')] });
  assert.throws(refused.result, /not mergeable/);
  assert.equal(refused.calls.merge, 1);
  const dropped = queueRun({ mergeFailures: Array.from({ length: 9 }, EOF_ERROR), deadline: 3 });
  assert.throws(dropped.result, /EOF/);
});

test('parseLandArgs parses --closes and --refs-only and rejects invalid input', () => {
  assert.deepEqual(parseLandArgs([]), { closes: [], refsOnly: false });
  assert.deepEqual(parseLandArgs(['--closes', '#7053,6819', '--closes=7053']), {
    closes: [7053, 6819],
    refsOnly: false,
  });
  assert.deepEqual(parseLandArgs(['--refs-only']), { closes: [], refsOnly: true });
  assert.throws(() => parseLandArgs(['--closes', 'abc']), /invalid issue number/);
  assert.throws(() => parseLandArgs(['--bogus']), /unknown argument/);
});

test('pullRequestBody appends missing Closes lines before the footer without duplicating', () => {
  const body = pullRequestBody('feat: finish (Closes #7044, Refs #7053)', { closes: [7044, 7053] });
  assert.equal((body.match(/Closes #7044/g) ?? []).length, 1);
  assert.match(body, /\n\nCloses #7053\n\n🤖 Generated with/);
});

test('land refuses Refs-only branches before pushing and allows --closes or --refs-only', () => {
  const refusedRepo = landingRepo('land-refs-refuse-');
  try {
    refusedRepo.commitFeature('feat: work (Refs #7053)');
    const res = refusedRepo.land();
    assert.equal(res.status, 1);
    assert.match(res.stderr, /not pushed:.*#7053.*--closes.*--refs-only/);
    assert.equal(refusedRepo.pullRequests().length, 0);
  } finally {
    releaseTestTempDir(refusedRepo.root);
  }

  const closesRepo = landingRepo('land-closes-flag-');
  try {
    closesRepo.commitFeature('feat: work (Refs #7053)');
    const res = closesRepo.land({}, ['--closes', '7053']);
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.match(closesRepo.pullRequests()[0].body, /^Closes #7053$/m);
  } finally {
    releaseTestTempDir(closesRepo.root);
  }

  const refsOnlyRepo = landingRepo('land-refs-only-flag-');
  try {
    refsOnlyRepo.commitFeature('feat: part 1 (Refs #7053)');
    const res = refsOnlyRepo.land({}, ['--refs-only']);
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.doesNotMatch(refsOnlyRepo.pullRequests()[0].body, /^Closes #7053$/m);
  } finally {
    releaseTestTempDir(refsOnlyRepo.root);
  }

  const alreadyClosesRepo = landingRepo('land-already-closes-');
  try {
    alreadyClosesRepo.commitFeature('feat: done (Closes #7044, Refs #6928)');
    const res = alreadyClosesRepo.land();
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.match(alreadyClosesRepo.pullRequests()[0].body, /Closes #7044/);
  } finally {
    releaseTestTempDir(alreadyClosesRepo.root);
  }
});
