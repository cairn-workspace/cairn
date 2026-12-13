import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const OPS_DIR = dirname(fileURLToPath(import.meta.url));
const SHIP_SCRIPT = join(OPS_DIR, 'ship-cairn-task.mjs');
const INTEGRATE_SCRIPT = join(OPS_DIR, 'integrate-slice.mjs');

function git(cwd, args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Cairn Test', '-c', 'user.email=test@cairn.local', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function createLocalOnlyRepoFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ship-cairn-task-'));
  const intWt = join(root, 'integration');
  const taskWt = join(root, 'task');
  const evidence = join(root, 'evidence');
  const lock = join(root, 'state', 'integrate.lock');

  mkdirSync(intWt, { recursive: true });
  git(intWt, ['init', '-b', 'integration/local']);
  mkdirSync(join(intWt, 'scripts'), { recursive: true });
  writeFileSync(
    join(intWt, 'scripts', 'e2e-affected.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(',
      "  'e2e-env.last',",
      '  JSON.stringify({',
      '    baseSha: process.env.PREPUSH_BASE_SHA ?? null,',
      '    port: process.env.E2E_PORT ?? null,',
      '  }),',
      ');',
      "if (process.env.FAKE_E2E_FAIL === '1') process.exit(1);",
      "console.log('[e2e:affected] ok');",
      '',
    ].join('\n'),
  );
  writeFileSync(join(intWt, '.gitignore'), 'e2e-env.last\n');
  git(intWt, ['add', 'scripts/e2e-affected.mjs', '.gitignore']);
  git(intWt, ['commit', '-m', 'chore: seed local integration branch']);
  git(intWt, ['worktree', 'add', '-b', 'cairn/task-s161', taskWt, 'integration/local']);

  return {
    root,
    intWt,
    taskWt,
    evidence,
    lock,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function runShip(fixture, extraEnv = {}) {
  return spawnSync(process.execPath, [SHIP_SCRIPT], {
    cwd: fixture.taskWt,
    encoding: 'utf8',
    env: {
      ...process.env,
      CAIRN_INTEGRATE_WORKTREE: fixture.intWt,
      CAIRN_INTEGRATE_EVIDENCE: fixture.evidence,
      CAIRN_INTEGRATE_LOCK: fixture.lock,
      CAIRN_HEAVY_WRAPPER: '',
      CAIRN_SHIP_SKIP_INSTALL: '1',
      ...extraEnv,
    },
  });
}

test('ships a clean cairn/task-* worktree onto local integration/local without an origin remote', () => {
  assert.equal(
    existsSync(SHIP_SCRIPT),
    true,
    'scripts/ops/ship-cairn-task.mjs must exist in the repository',
  );
  assert.equal(
    existsSync(INTEGRATE_SCRIPT),
    true,
    'scripts/ops/integrate-slice.mjs must exist in the repository',
  );

  const fixture = createLocalOnlyRepoFixture();
  try {
    const baseHead = git(fixture.intWt, ['rev-parse', 'HEAD']);
    writeFileSync(join(fixture.taskWt, 'feature.txt'), 'landed via repo gate\n');
    git(fixture.taskWt, ['add', 'feature.txt']);
    git(fixture.taskWt, ['commit', '-m', 'feat: task change']);
    const taskHead = git(fixture.taskWt, ['rev-parse', 'HEAD']);

    const res = runShip(fixture);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(git(fixture.intWt, ['rev-parse', 'HEAD']), taskHead);

    const gate = JSON.parse(
      readFileSync(join(fixture.evidence, 'cairn-task-s161', 'gate-e2e.json'), 'utf8'),
    );
    assert.equal(gate.result, 'pass');
    assert.equal(gate.head_sha, taskHead);
    assert.equal(gate.base_ref, 'integration/local');
    assert.equal(gate.merge_base, baseHead);

    const e2eEnv = JSON.parse(readFileSync(join(fixture.taskWt, 'e2e-env.last'), 'utf8'));
    assert.equal(e2eEnv.baseSha, baseHead);
    assert.match(String(e2eEnv.port), /^[1-9]\d*$/);
  } finally {
    fixture.cleanup();
  }
});

test('refuses to ship when the task worktree has uncommitted changes', () => {
  assert.equal(existsSync(SHIP_SCRIPT), true);
  const fixture = createLocalOnlyRepoFixture();
  try {
    const before = git(fixture.intWt, ['rev-parse', 'HEAD']);
    writeFileSync(join(fixture.taskWt, 'dirty.txt'), 'uncommitted\n');

    const res = runShip(fixture);
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, /task worktree is dirty/);
    assert.equal(git(fixture.intWt, ['rev-parse', 'HEAD']), before);
  } finally {
    fixture.cleanup();
  }
});

test('rebases automatically onto an advanced local integration/local and reruns e2e before landing', () => {
  assert.equal(existsSync(SHIP_SCRIPT), true);
  const fixture = createLocalOnlyRepoFixture();
  try {
    writeFileSync(join(fixture.taskWt, 'task-a.txt'), 'from task\n');
    git(fixture.taskWt, ['add', 'task-a.txt']);
    git(fixture.taskWt, ['commit', '-m', 'feat: task A']);

    writeFileSync(join(fixture.intWt, 'mainline-b.txt'), 'from integration\n');
    git(fixture.intWt, ['add', 'mainline-b.txt']);
    git(fixture.intWt, ['commit', '-m', 'feat: mainline B']);

    const res = runShip(fixture);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(existsSync(join(fixture.evidence, 'cairn-task-s161', 'e2e-attempt-2.log')), true);
    assert.equal(existsSync(join(fixture.intWt, 'task-a.txt')), true);
    assert.equal(existsSync(join(fixture.intWt, 'mainline-b.txt')), true);
  } finally {
    fixture.cleanup();
  }
});

test('integrate-slice refuses missing or mismatched gate-e2e.json', () => {
  assert.equal(existsSync(INTEGRATE_SCRIPT), true);
  const fixture = createLocalOnlyRepoFixture();
  try {
    const baseHead = git(fixture.intWt, ['rev-parse', 'HEAD']);
    writeFileSync(join(fixture.taskWt, 'unreviewed.txt'), 'v1\n');
    git(fixture.taskWt, ['add', 'unreviewed.txt']);
    git(fixture.taskWt, ['commit', '-m', 'feat: unreviewed']);

    const missing = spawnSync(
      process.execPath,
      [INTEGRATE_SCRIPT, '--slice', 'cairn-task-s161', '--branch', 'cairn/task-s161'],
      {
        cwd: fixture.intWt,
        encoding: 'utf8',
        env: {
          ...process.env,
          CAIRN_INTEGRATE_WORKTREE: fixture.intWt,
          CAIRN_INTEGRATE_EVIDENCE: fixture.evidence,
          CAIRN_INTEGRATE_LOCK: fixture.lock,
        },
      },
    );
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout, /"integrated":false/);

    mkdirSync(join(fixture.evidence, 'cairn-task-s161'), { recursive: true });
    writeFileSync(
      join(fixture.evidence, 'cairn-task-s161', 'gate-e2e.json'),
      JSON.stringify({ result: 'pass', head_sha: baseHead }),
    );
    const mismatched = spawnSync(
      process.execPath,
      [INTEGRATE_SCRIPT, '--slice', 'cairn-task-s161', '--branch', 'cairn/task-s161'],
      {
        cwd: fixture.intWt,
        encoding: 'utf8',
        env: {
          ...process.env,
          CAIRN_INTEGRATE_WORKTREE: fixture.intWt,
          CAIRN_INTEGRATE_EVIDENCE: fixture.evidence,
          CAIRN_INTEGRATE_LOCK: fixture.lock,
        },
      },
    );
    assert.notEqual(mismatched.status, 0);
    assert.match(mismatched.stdout, /neither the reviewed head/);
    assert.equal(git(fixture.intWt, ['rev-parse', 'HEAD']), baseHead);
  } finally {
    fixture.cleanup();
  }
});

test('ships a cairn/task-* worktree from a separate clone of integration/local and handles rebase', () => {
  const root = mkdtempSync(join(tmpdir(), 'ship-cairn-task-clone-'));
  const intWt = join(root, 'integration');
  const cloneRepo = join(root, 'clone-repo');
  const taskWt = join(root, 'task-wt');
  const evidence = join(root, 'evidence');
  const lock = join(root, 'state', 'integrate.lock');

  try {
    mkdirSync(intWt, { recursive: true });
    git(intWt, ['init', '-b', 'integration/local']);
    mkdirSync(join(intWt, 'scripts'), { recursive: true });
    writeFileSync(
      join(intWt, 'scripts', 'e2e-affected.mjs'),
      "console.log('[e2e:affected] ok');\n",
    );
    git(intWt, ['add', 'scripts/e2e-affected.mjs']);
    git(intWt, ['commit', '-m', 'chore: seed integration']);

    // Production topology: project has a separate clone whose origin is integration worktree,
    // and the task runs in a worktree of that clone on branch cairn/task-*.
    git(root, ['clone', intWt, cloneRepo]);
    git(cloneRepo, [
      'worktree',
      'add',
      '-b',
      'cairn/task-clone-1',
      taskWt,
      'origin/integration/local',
    ]);

    writeFileSync(join(taskWt, 'from-clone.txt'), 'clone fix\n');
    git(taskWt, ['add', 'from-clone.txt']);
    git(taskWt, ['commit', '-m', 'fix: change inside separate clone']);

    // Advance integration/local independently so ship-cairn-task must also rebase & re-sync.
    writeFileSync(join(intWt, 'upstream.txt'), 'upstream advance\n');
    git(intWt, ['add', 'upstream.txt']);
    git(intWt, ['commit', '-m', 'chore: advance integration']);

    const res = runShip({ taskWt, intWt, evidence, lock });
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(existsSync(join(intWt, 'from-clone.txt')), true);
    assert.equal(existsSync(join(intWt, 'upstream.txt')), true);
    assert.equal(git(intWt, ['rev-parse', 'HEAD']), git(taskWt, ['rev-parse', 'HEAD']));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('s161b: ship gate defaults to in-repo heavy.sh and durable XDG state evidence with zero legacy handoff dir refs', async () => {
  const heavyPath = join(OPS_DIR, 'heavy.sh');
  assert.equal(existsSync(heavyPath), true, 'scripts/ops/heavy.sh must exist');

  const prevHeavy = process.env.CAIRN_HEAVY_WRAPPER;
  try {
    delete process.env.CAIRN_HEAVY_WRAPPER;
    const { resolveHeavyCommand } = await import(`./ship-cairn-task.mjs?s161b=${Date.now()}`);
    const resolved = resolveHeavyCommand();
    assert.equal(resolved.cmd, heavyPath);
  } finally {
    if (prevHeavy === undefined) delete process.env.CAIRN_HEAVY_WRAPPER;
    else process.env.CAIRN_HEAVY_WRAPPER = prevHeavy;
  }

  for (const rel of ['ship-cairn-task.mjs', 'integrate-slice.mjs', 'heavy.sh']) {
    const content = readFileSync(join(OPS_DIR, rel), 'utf8');
    assert.equal(
      content.includes(['cairn', 'handoff'].join('-')),
      false,
      `scripts/ops/${rel} must not reference legacy handoff dir`,
    );
  }
});
