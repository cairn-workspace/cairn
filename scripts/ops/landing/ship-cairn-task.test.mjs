import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHIP_SCRIPT = path.join(OPS_DIR, 'ship-cairn-task.mjs');
const INTEGRATE_SCRIPT = path.join(OPS_DIR, 'integrate-slice.mjs');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitIdentity(cwd) {
  git(cwd, ['config', 'user.email', '157263579+xiechimon@users.noreply.github.com']);
  git(cwd, ['config', 'user.name', 'xiechimon']);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createBareOriginWithMain(rootDir) {
  const bareDir = path.join(rootDir, 'origin.git');
  const seedDir = path.join(rootDir, 'seed');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(seedDir, { recursive: true });

  git(bareDir, ['init', '--bare', '--initial-branch=main']);
  git(seedDir, ['init', '--initial-branch=main']);
  initGitIdentity(seedDir);

  fs.writeFileSync(path.join(seedDir, 'README.md'), '# Cairn\n', 'utf8');
  git(seedDir, ['add', 'README.md']);
  git(seedDir, ['commit', '-m', 'chore: initial main commit']);
  git(seedDir, ['remote', 'add', 'origin', bareDir]);
  git(seedDir, ['push', '-u', 'origin', 'main']);

  return { bareDir, seedDir };
}

function createStubScripts(rootDir, { advanceMainOnFirstGate = null } = {}) {
  const binDir = path.join(rootDir, 'stubs');
  fs.mkdirSync(binDir, { recursive: true });

  const logFile = path.join(rootDir, 'invocations.jsonl');
  const landScript = path.join(binDir, 'land.mjs');
  const s175Script = path.join(binDir, 'run-s175-gates.mjs');

  const advanceBlock = advanceMainOnFirstGate
    ? [
        `const marker = ${JSON.stringify(path.join(rootDir, 'gate-ran-once'))};`,
        'if (!fs.existsSync(marker)) {',
        '  fs.writeFileSync(marker, "1", "utf8");',
        `  const seedDir = ${JSON.stringify(advanceMainOnFirstGate)};`,
        '  fs.writeFileSync(path.join(seedDir, "upstream.txt"), "upstream change\\n", "utf8");',
        '  execFileSync("git", ["add", "upstream.txt"], { cwd: seedDir });',
        '  execFileSync("git", ["commit", "-m", "chore: advance main while testing"], { cwd: seedDir });',
        '  execFileSync("git", ["push", "origin", "main"], { cwd: seedDir });',
        '}',
      ].join('\n')
    : '';

  fs.writeFileSync(
    s175Script,
    [
      "import { execFileSync } from 'node:child_process';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const entry = {',
      "  step: 's175',",
      '  baseSha: process.env.PREPUSH_BASE_SHA ?? null,',
      '};',
      "fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');",
      advanceBlock,
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    landScript,
    [
      "import { execFileSync } from 'node:child_process';",
      "import fs from 'node:fs';",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const entry = {',
      "  step: 'land',",
      '  argv: process.argv.slice(2),',
      '};',
      "fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');",
      "execFileSync('git', ['push', 'origin', 'HEAD:main'], { stdio: 'inherit' });",
      '',
    ].join('\n'),
    'utf8',
  );

  return { logFile, landScript, s175Script };
}

function readInvocations(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('ship-cairn-task single-trunk main workflow', () => {
  it('ships cleanly onto main via quality gates -> gate-checks.json -> land', () => {
    const rootDir = makeTempDir('cairn-ship-main-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/s172-demo']);
      fs.writeFileSync(path.join(cloneDir, 'feature.txt'), 'hello\n', 'utf8');
      git(cloneDir, ['add', 'feature.txt']);
      git(cloneDir, ['commit', '-m', 'feat: add feature']);

      const stubs = createStubScripts(rootDir);
      const xdgState = path.join(rootDir, 'xdg-state');

      const res = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--slice', 's172-demo', '--worktree', cloneDir],
        {
          cwd: cloneDir,
          env: {
            ...process.env,
            XDG_STATE_HOME: xdgState,
            CAIRN_LAND_SCRIPT: stubs.landScript,
            CAIRN_S175_GATES_SCRIPT: stubs.s175Script,
          },
          encoding: 'utf8',
        },
      );

      assert.equal(res.status, 0, res.stderr || res.stdout);
      const out = JSON.parse(res.stdout.trim());
      assert.equal(out.integrated, true);
      assert.equal(out.landed_on, 'main');

      const gatePath = path.join(xdgState, 'cairn', 'evidence', 's172-demo', 'gate-checks.json');
      assert.equal(fs.existsSync(gatePath), true);
      const gate = JSON.parse(fs.readFileSync(gatePath, 'utf8'));
      assert.equal(gate.verdict, 'PASS');
      assert.equal(gate.head, git(cloneDir, ['rev-parse', 'HEAD']));
      assert.equal(gate.producer, 'integrate-slice');
      assert.match(gate.run_id, /^gate-\d+-[0-9a-f]{8}$/);
      assert.match(gate.log_digest, /^sha256:[0-9a-f]{64}$/);
      assert.equal(fs.existsSync(gate.log_path), true);

      const steps = readInvocations(stubs.logFile);
      assert.deepEqual(
        steps.map((s) => s.step),
        ['s175', 'land'],
      );
      assert.equal(git(bareDir, ['rev-parse', 'main']), git(cloneDir, ['rev-parse', 'HEAD']));
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('records exit code and output tail of a failed gate where the runner can read it', () => {
    const rootDir = makeTempDir('cairn-ship-outcome-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/outcome']);
      fs.writeFileSync(path.join(cloneDir, 'f.txt'), 'f\n', 'utf8');
      git(cloneDir, ['add', 'f.txt']);
      git(cloneDir, ['commit', '-m', 'feat: f']);

      const stubs = createStubScripts(rootDir);
      fs.writeFileSync(
        stubs.landScript,
        "process.stderr.write('fast gate failed: comment-source-gate exit 1\\n'); process.exit(1);\n",
        'utf8',
      );
      const res = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--slice', 'outcome', '--worktree', cloneDir],
        {
          cwd: cloneDir,
          env: {
            ...process.env,
            XDG_STATE_HOME: path.join(rootDir, 'xdg-state'),
            CAIRN_LAND_SCRIPT: stubs.landScript,
            CAIRN_S175_GATES_SCRIPT: stubs.s175Script,
          },
          encoding: 'utf8',
        },
      );
      assert.notEqual(res.status, 0);
      const gitDir = git(cloneDir, ['rev-parse', '--absolute-git-dir']);
      const outcome = JSON.parse(
        fs.readFileSync(path.join(gitDir, 'cairn-ship-outcome.json'), 'utf8'),
      );
      assert.equal(outcome.exitCode, res.status);
      assert.equal(outcome.head, git(cloneDir, ['rev-parse', 'HEAD']));
      assert.match(outcome.tail, /fast gate failed: comment-source-gate exit 1/);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('preserves stderr tail alongside verbose stdout in failed ship outcome', () => {
    const rootDir = makeTempDir('cairn-ship-outcome-stderr-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/outcome-stderr']);
      fs.writeFileSync(path.join(cloneDir, 'f.txt'), 'f\n', 'utf8');
      git(cloneDir, ['add', 'f.txt']);
      git(cloneDir, ['commit', '-m', 'feat: f']);

      const stubs = createStubScripts(rootDir);
      fs.writeFileSync(
        stubs.landScript,
        [
          "process.stdout.write('table ok\\n'.repeat(2500));",
          "process.stderr.write('fatal: git push authentication failed\\n');",
          'process.exit(128);',
        ].join('\n'),
        'utf8',
      );
      const res = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--slice', 'outcome-stderr', '--worktree', cloneDir],
        {
          cwd: cloneDir,
          env: {
            ...process.env,
            XDG_STATE_HOME: path.join(rootDir, 'xdg-state'),
            CAIRN_LAND_SCRIPT: stubs.landScript,
            CAIRN_S175_GATES_SCRIPT: stubs.s175Script,
          },
          encoding: 'utf8',
        },
      );
      assert.notEqual(res.status, 0);
      const gitDir = git(cloneDir, ['rev-parse', '--absolute-git-dir']);
      const outcome = JSON.parse(
        fs.readFileSync(path.join(gitDir, 'cairn-ship-outcome.json'), 'utf8'),
      );
      assert.equal(outcome.exitCode, res.status);
      assert.match(outcome.tail, /fatal: git push authentication failed/);
      assert.match(outcome.tail, /table ok/);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  for (const { label, author, subject, reason } of [
    {
      label: 'a machine-local author',
      author: 'xmon <cairn@localhost>',
      subject: 'fix(web): stop ghost hover cards',
      reason: /cairn@localhost/,
    },
    {
      label: 'a protocol header subject',
      author: 'xiechimon <157263579+xiechimon@users.noreply.github.com>',
      subject: '[Forwarded verbatim from the owner]',
      reason: /protocol header/,
    },
  ]) {
    it(`refuses to ship a task commit with ${label} when it cannot repair it`, () => {
      const rootDir = makeTempDir('cairn-ship-hygiene-');
      try {
        const { bareDir } = createBareOriginWithMain(rootDir);
        const cloneDir = path.join(rootDir, 'clone');
        git(rootDir, ['clone', bareDir, cloneDir]);
        initGitIdentity(cloneDir);
        git(cloneDir, ['checkout', '-b', 'lane/hygiene']);
        fs.writeFileSync(path.join(cloneDir, 'feature.txt'), 'hello\n', 'utf8');
        git(cloneDir, ['add', 'feature.txt']);
        git(cloneDir, ['commit', '-m', subject, `--author=${author}`]);
        const stubs = createStubScripts(rootDir);

        const res = spawnSync(
          process.execPath,
          [SHIP_SCRIPT, '--slice', 'hygiene', '--worktree', cloneDir],
          {
            cwd: cloneDir,
            encoding: 'utf8',
            env: {
              ...process.env,
              XDG_STATE_HOME: path.join(rootDir, 'xdg-state'),
              CAIRN_LAND_SCRIPT: stubs.landScript,
              CAIRN_S175_GATES_SCRIPT: stubs.s175Script,
            },
          },
        );

        assert.notEqual(res.status, 0);
        assert.match(res.stderr, /Refusing to ship/);
        assert.match(res.stderr, reason);
        assert.match(res.stderr, /could not: reword the commit and reset its author/);
        assert.deepEqual(readInvocations(stubs.logFile), []);
      } finally {
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    });
  }

  it('repairs the old auto-commit (local author, forwarded-header subject) itself and ships it without a model step', () => {
    const rootDir = makeTempDir('cairn-ship-repair-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'cairn/task-abc']);
      fs.writeFileSync(path.join(cloneDir, 'feature.txt'), 'hello\n', 'utf8');
      git(cloneDir, ['add', 'feature.txt']);
      git(cloneDir, [
        'commit',
        '-m',
        '[Forwarded verbatim from the owner]',
        '-m',
        'Lane: m-1/abc',
        '--author=xmon <cairn@localhost>',
      ]);
      const treeBefore = git(cloneDir, ['rev-parse', 'HEAD^{tree}']);
      const originTaskBranchBefore = git(bareDir, ['branch', '--list']);
      const stubs = createStubScripts(rootDir);

      const res = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--slice', 'repair', '--worktree', cloneDir],
        {
          cwd: cloneDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'xiechimon',
            GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
            CAIRN_TASK_TITLE: 'fix(web): stop ghost hover cards',
            XDG_STATE_HOME: path.join(rootDir, 'xdg-state'),
            CAIRN_LAND_SCRIPT: stubs.landScript,
            CAIRN_S175_GATES_SCRIPT: stubs.s175Script,
          },
        },
      );

      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.equal(
        git(bareDir, ['log', '-1', '--format=%s|%an|%ae', 'main']),
        'fix(web): stop ghost hover cards|xiechimon|157263579+xiechimon@users.noreply.github.com',
      );
      assert.match(git(bareDir, ['log', '-1', '--format=%B', 'main']), /Lane: m-1\/abc/);
      assert.equal(git(bareDir, ['rev-parse', 'main^{tree}']), treeBefore);
      assert.equal(git(bareDir, ['branch', '--list']), originTaskBranchBefore);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('refuses to ship when working tree is dirty', () => {
    const rootDir = makeTempDir('cairn-ship-dirty-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/dirty']);
      fs.writeFileSync(path.join(cloneDir, 'untracked.txt'), 'dirty\n', 'utf8');

      const res = spawnSync(process.execPath, [SHIP_SCRIPT, '--slice', 'dirty'], {
        cwd: cloneDir,
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /dirty/i);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('auto-rebases and retries when origin/main advances during testing', () => {
    const rootDir = makeTempDir('cairn-ship-rebase-');
    try {
      const { bareDir, seedDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/rebase-test']);
      fs.writeFileSync(path.join(cloneDir, 'slice.txt'), 'slice\n', 'utf8');
      git(cloneDir, ['add', 'slice.txt']);
      git(cloneDir, ['commit', '-m', 'feat: slice change']);

      const stubs = createStubScripts(rootDir, { advanceMainOnFirstGate: seedDir });
      const xdgState = path.join(rootDir, 'xdg-state');

      const res = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--slice', 'rebase-test', '--worktree', cloneDir],
        {
          cwd: cloneDir,
          env: {
            ...process.env,
            XDG_STATE_HOME: xdgState,
            CAIRN_LAND_SCRIPT: stubs.landScript,
            CAIRN_S175_GATES_SCRIPT: stubs.s175Script,
          },
          encoding: 'utf8',
        },
      );

      assert.equal(res.status, 0, res.stderr || res.stdout);
      const steps = readInvocations(stubs.logFile);
      assert.equal(
        steps.filter((s) => s.step === 's175').length,
        2,
        'should rerun the gates after rebasing onto advanced main',
      );
      assert.equal(git(bareDir, ['rev-parse', 'main']), git(cloneDir, ['rev-parse', 'HEAD']));
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rejects integrate-slice when gate-checks.json is missing or HEAD mismatched', () => {
    const rootDir = makeTempDir('cairn-integrate-gate-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/missing-gate']);
      fs.writeFileSync(path.join(cloneDir, 'a.txt'), 'a\n', 'utf8');
      git(cloneDir, ['add', 'a.txt']);
      git(cloneDir, ['commit', '-m', 'feat: a']);

      const evidenceDir = path.join(rootDir, 'evidence');
      const missingRes = spawnSync(
        process.execPath,
        [INTEGRATE_SCRIPT, '--slice', 'missing-gate', '--evidence-dir', evidenceDir],
        { cwd: cloneDir, encoding: 'utf8' },
      );
      assert.notEqual(missingRes.status, 0);
      assert.match(missingRes.stderr, /MISSING_GATE/);

      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.writeFileSync(
        path.join(evidenceDir, 'gate-checks.json'),
        JSON.stringify({ verdict: 'PASS', head: '0000000000000000000000000000000000000000' }),
        'utf8',
      );
      const mismatchRes = spawnSync(
        process.execPath,
        [INTEGRATE_SCRIPT, '--slice', 'missing-gate', '--evidence-dir', evidenceDir],
        { cwd: cloneDir, encoding: 'utf8' },
      );
      assert.notEqual(mismatchRes.status, 0);
      assert.match(mismatchRes.stderr, /UNTRUSTED_GATE_EVIDENCE/);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rejects forged agent-written PASS gate-checks.json even when HEAD matches (s202)', () => {
    const rootDir = makeTempDir('cairn-integrate-forged-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/forged-gate']);
      fs.writeFileSync(path.join(cloneDir, 'forged.txt'), 'forged\n', 'utf8');
      git(cloneDir, ['add', 'forged.txt']);
      git(cloneDir, ['commit', '-m', 'feat: forged test']);
      const headSha = git(cloneDir, ['rev-parse', 'HEAD']);

      const evidenceDir = path.join(rootDir, 'evidence');
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.writeFileSync(
        path.join(evidenceDir, 'gate-checks.json'),
        JSON.stringify({
          result: 'pass',
          verdict: 'PASS',
          head: headSha,
          evidence: 'hand-written-by-agent',
        }),
        'utf8',
      );

      const forgedRes = spawnSync(
        process.execPath,
        [INTEGRATE_SCRIPT, '--slice', 'forged-gate', '--evidence-dir', evidenceDir, '--dry-run'],
        { cwd: cloneDir, encoding: 'utf8' },
      );
      assert.notEqual(
        forgedRes.status,
        0,
        `integrate-slice must refuse forged PASS file, got stdout=${forgedRes.stdout}`,
      );
      assert.match(forgedRes.stderr, /UNTRUSTED_GATE_EVIDENCE/);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('verifies GitHub Actions run bound to exact HEAD SHA via --github-ci (s202)', () => {
    const rootDir = makeTempDir('cairn-integrate-ghci-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'lane/ghci-gate']);
      fs.writeFileSync(path.join(cloneDir, 'ghci.txt'), 'ghci\n', 'utf8');
      git(cloneDir, ['add', 'ghci.txt']);
      git(cloneDir, ['commit', '-m', 'feat: ghci test']);
      const headSha = git(cloneDir, ['rev-parse', 'HEAD']);

      const ghStub = path.join(rootDir, 'gh-ci-stub.mjs');
      fs.writeFileSync(
        ghStub,
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          'const argv = process.argv.slice(2);',
          "const sha = argv[argv.indexOf('--sha') + 1];",
          "const state = argv[argv.indexOf('--state') + 1];",
          "if (sha !== process.env.EXPECTED_SHA) { console.error('sha mismatch'); process.exit(1); }",
          "const dir = path.join(state, 'github-evidence');",
          'fs.mkdirSync(dir, { recursive: true });',
          "fs.writeFileSync(path.join(dir, sha + '.json'), JSON.stringify({ sha, green: true }));",
          "console.log('green ' + sha);",
          '',
        ].join('\n'),
        'utf8',
      );

      const evidenceDir = path.join(rootDir, 'evidence');
      const res = spawnSync(
        process.execPath,
        [
          INTEGRATE_SCRIPT,
          '--slice',
          'ghci-gate',
          '--github-ci',
          '--repo',
          'xiechimon/cairn',
          '--evidence-dir',
          evidenceDir,
          '--dry-run',
        ],
        {
          cwd: cloneDir,
          env: {
            ...process.env,
            CAIRN_GITHUB_CI_EVIDENCE_SCRIPT: ghStub,
            EXPECTED_SHA: headSha,
          },
          encoding: 'utf8',
        },
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const out = JSON.parse(res.stdout.trim());
      assert.equal(out.producer, 'github-actions');
      assert.match(out.run_id, /^github-ci-\d+-[0-9a-f]{8}$/);
      assert.match(out.log_digest, /^sha256:[0-9a-f]{64}$/);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('runs the quality gates of the shipped worktree without a hardcoded integrate checkout', () => {
    const rootDir = makeTempDir('cairn-ship-default-paths-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'cairn/task-default-paths']);

      const logFile = path.join(rootDir, 'default-invocations.jsonl');
      const gateScript = path.join('scripts', 'ops', 'quality', 'run-s175-gates.mjs');
      fs.mkdirSync(path.dirname(path.join(cloneDir, gateScript)), { recursive: true });
      fs.writeFileSync(
        path.join(cloneDir, gateScript),
        [
          "import fs from 'node:fs';",
          `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ step: 's175' }) + '\\n', 'utf8');`,
          '',
        ].join('\n'),
        'utf8',
      );
      git(cloneDir, ['add', gateScript]);
      git(cloneDir, ['commit', '-m', 'chore: add repo-layout gate script']);

      const xdgState = path.join(rootDir, 'xdg-state');
      const cleanEnv = { ...process.env };
      delete cleanEnv.CAIRN_S175_GATES_SCRIPT;
      delete cleanEnv.CAIRN_SKIP_S175_GATES;
      delete cleanEnv.CAIRN_INTEGRATE_WORKTREE;
      delete cleanEnv.CAIRN_EVIDENCE_DIR;
      cleanEnv.CAIRN_INTEGRATE_LOCAL_ONLY = '1';
      cleanEnv.XDG_STATE_HOME = xdgState;

      const dryRes = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--dry-run', '--worktree', cloneDir],
        {
          cwd: cloneDir,
          env: cleanEnv,
          encoding: 'utf8',
        },
      );

      assert.equal(dryRes.status, 0, dryRes.stderr || dryRes.stdout);
      const dryOut = JSON.parse(dryRes.stdout.trim());
      assert.equal(dryOut.dryRun, true);
      assert.deepEqual(readInvocations(logFile), [{ step: 's175' }]);

      fs.rmSync(logFile, { force: true });
      const realRes = spawnSync(process.execPath, [SHIP_SCRIPT, '--worktree', cloneDir], {
        cwd: cloneDir,
        env: cleanEnv,
        encoding: 'utf8',
      });

      assert.equal(realRes.status, 0, realRes.stderr || realRes.stdout);
      const realOut = JSON.parse(realRes.stdout.trim());
      assert.equal(realOut.integrated, true);
      assert.deepEqual(readInvocations(logFile), [{ step: 's175' }]);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('strips ANSI escapes, bounds output, and preserves stdout CI URL + tail on 150KB noisy prefix failures (s224)', () => {
    const ansiRe = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`);
    const rootDir = makeTempDir('cairn-ship-noisy-tail-');
    try {
      const { bareDir } = createBareOriginWithMain(rootDir);
      const cloneDir = path.join(rootDir, 'clone');
      git(rootDir, ['clone', bareDir, cloneDir]);
      initGitIdentity(cloneDir);
      git(cloneDir, ['checkout', '-b', 'cairn/task-s224-noisy']);
      fs.writeFileSync(path.join(cloneDir, 'feature.txt'), 's224\n', 'utf8');
      git(cloneDir, ['add', 'feature.txt']);
      git(cloneDir, ['commit', '-m', 'feat: trigger noisy failure']);

      const xdgState = path.join(rootDir, 'xdg-state');
      const passScript = path.join(rootDir, 'pass.mjs');
      fs.writeFileSync(passScript, 'process.exit(0);\n', 'utf8');

      const noisyLand = path.join(rootDir, 'noisy-land.mjs');
      fs.writeFileSync(
        noisyLand,
        [
          'const noisy = "\\x1b[33mWARN\\x1b[0m biome ci . warning line padding 0123456789abcdef\\n";',
          'process.stderr.write(noisy.repeat(Math.ceil((150 * 1024) / noisy.length)));',
          'process.stdout.write("[land] ci run: https://github.com/xiechimon/cairn/actions/runs/49221700710\\n");',
          'process.stdout.write("[ci-run] failed job: vitest-light (2) TAIL_LAND_ERROR\\n");',
          'process.exit(1);',
        ].join('\n'),
        'utf8',
      );

      const landEnv = {
        ...process.env,
        CAIRN_SKIP_S175_GATES: '1',
        CAIRN_LAND_SCRIPT: noisyLand,
        XDG_STATE_HOME: xdgState,
      };
      delete landEnv.CAIRN_INTEGRATE_LOCAL_ONLY;

      const landRes = spawnSync(
        process.execPath,
        [
          path.join(OPS_DIR, 'integrate-slice.mjs'),
          '--run-checks',
          '--slice',
          's224-land',
          '--branch',
          'cairn/task-s224-noisy',
          '--base',
          'main',
          '--worktree',
          cloneDir,
        ],
        { cwd: cloneDir, env: landEnv, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
      );

      assert.notEqual(landRes.status, 0);
      const landOut = `${landRes.stderr}\n${landRes.stdout}`;
      assert.equal(ansiRe.test(landOut), false, 'expected ANSI escapes to be stripped');
      const runUrlMatch = landOut.match(/https:\/\/[^\s\\"]+/);
      assert.ok(runUrlMatch, 'expected GitHub Actions run URL from stdout');
      const runUrl = new URL(runUrlMatch[0]);
      assert.equal(runUrl.hostname, 'github.com');
      assert.equal(runUrl.pathname, '/xiechimon/cairn/actions/runs/49221700710');
      assert.ok(landOut.includes('TAIL_LAND_ERROR'), 'expected tail failure reason from stdout');
      assert.ok(landOut.length < 40_000, `expected bounded output, got ${landOut.length}`);

      const noisyGate = path.join(rootDir, 'noisy-gate.mjs');
      fs.writeFileSync(
        noisyGate,
        [
          'const noisy = "\\x1b[31mERR\\x1b[0m noisy gate prefix padding 0123456789abcdef0123456789abcdef\\n";',
          'process.stderr.write(noisy.repeat(Math.ceil((150 * 1024) / noisy.length)));',
          'process.stdout.write("TAIL_GATE_ERROR: failing check:99\\n");',
          'process.exit(1);',
        ].join('\n'),
        'utf8',
      );

      const gateEnv = {
        ...process.env,
        CAIRN_INTEGRATE_LOCAL_ONLY: '1',
        CAIRN_S175_GATES_SCRIPT: noisyGate,
        CAIRN_LAND_SCRIPT: passScript,
        XDG_STATE_HOME: xdgState,
      };
      const gateRes = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--slice', 's224-gate', '--worktree', cloneDir],
        { cwd: cloneDir, env: gateEnv, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
      );

      assert.notEqual(gateRes.status, 0);
      const gateOut = `${gateRes.stderr}\n${gateRes.stdout}`;
      assert.equal(ansiRe.test(gateOut), false, 'expected ANSI escapes to be stripped');
      assert.ok(
        gateOut.includes('TAIL_GATE_ERROR: failing check:99'),
        'expected tail failure marker from gate stdout',
      );
      assert.ok(gateOut.length < 40_000, `expected bounded output, got ${gateOut.length}`);

      const stderrOnlyLand = path.join(rootDir, 'stderr-only-land.mjs');
      fs.writeFileSync(
        stderrOnlyLand,
        [
          "import fs from 'node:fs';",
          'const noisy = "\\x1b[33mWARN\\x1b[0m biome ci . stderr warning line padding 0123456789abcdef\\n";',
          'fs.writeSync(2, noisy.repeat(Math.ceil((150 * 1024) / noisy.length)));',
          'fs.writeSync(2, "https://github.com/xiechimon/cairn/actions/runs/49229999999\\nTAIL_STDERR_ONLY_ERROR\\n");',
          'process.exit(1);',
        ].join('\n'),
        'utf8',
      );
      const stderrOnlyRes = spawnSync(
        process.execPath,
        [SHIP_SCRIPT, '--slice', 's207-stderr-only', '--worktree', cloneDir],
        {
          cwd: cloneDir,
          env: { ...landEnv, CAIRN_LAND_SCRIPT: stderrOnlyLand },
          encoding: 'utf8',
          maxBuffer: 20 * 1024 * 1024,
        },
      );
      assert.notEqual(stderrOnlyRes.status, 0);
      const stderrOnlyOut = `${stderrOnlyRes.stderr}\n${stderrOnlyRes.stdout}`;
      assert.equal(
        ansiRe.test(stderrOnlyOut),
        false,
        'expected ANSI escapes stripped on stderr-only',
      );
      assert.ok(
        stderrOnlyOut.includes('https://github.com/xiechimon/cairn/actions/runs/49229999999'),
        'expected GitHub Actions run URL preserved on 150KB stderr-only failure',
      );
      assert.ok(
        stderrOnlyOut.includes('TAIL_STDERR_ONLY_ERROR'),
        'expected tail marker preserved on 150KB stderr-only failure',
      );
      assert.ok(
        stderrOnlyOut.length < 40_000,
        `expected bounded output on stderr-only, got ${stderrOnlyOut.length}`,
      );
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
