import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';

const repoRoot = resolve(import.meta.dirname, '../../..');
const workflowPath = join(repoRoot, '.github/workflows/runner-release.yml');

test('nextRunnerVersion continues from the runner-artifacts manifest and needs no desktop-v* release', async () => {
  const { nextRunnerVersion } = await import('./runner-release-decide.mjs');
  assert.equal(nextRunnerVersion({ runnerManifest: null }), '0.1.1');
  assert.equal(nextRunnerVersion({ runnerManifest: { version: '0.1.1200' } }), '0.1.1201');
  assert.equal(nextRunnerVersion({ runnerManifest: { version: 'not-a-version' } }), '0.1.1');
});

test('runnerSourcesChanged filters strictly to runner paths and skips docs/web changes', (t) => {
  return import('./runner-release-decide.mjs').then(({ runnerSourcesChanged }) => {
    const dir = makeTestTempDir('runner-diff-');
    t.after(() => releaseTestTempDir(dir));
    const git = (...args) =>
      execFileSync('git', Array.isArray(args[0]) ? args[0] : args, { cwd: dir, encoding: 'utf8' });
    git('init', '--quiet');
    git('config', 'user.name', 'Runner Test');
    git('config', 'user.email', 'runner@example.com');
    mkdirSync(join(dir, 'apps/daemon/src'), { recursive: true });
    mkdirSync(join(dir, 'apps/nsh/src'), { recursive: true });
    mkdirSync(join(dir, 'packages/shared/src/protocol'), { recursive: true });
    mkdirSync(join(dir, 'packages/oar-runtime/src'), { recursive: true });
    writeFileSync(join(dir, 'apps/daemon/src/cli.ts'), 'export const v = 1;\n');
    writeFileSync(join(dir, 'apps/nsh/src/App.tsx'), 'export const w = 1;\n');
    writeFileSync(
      join(dir, 'packages/shared/src/protocol/desktop-shell.ts'),
      'export const s = 1;\n',
    );
    writeFileSync(join(dir, 'packages/oar-runtime/src/adapter.ts'), 'export const a = 1;\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD').trim();

    writeFileSync(join(dir, 'apps/nsh/src/App.tsx'), 'export const w = 2;\n');
    git('add', 'apps/nsh/src/App.tsx');
    git('commit', '--quiet', '-m', 'nsh only');
    const webSha = git('rev-parse', 'HEAD').trim();
    assert.equal(runnerSourcesChanged({ baseSha, sha: webSha, git }).changed, false);

    writeFileSync(join(dir, 'apps/daemon/src/cli.ts'), 'export const v = 2;\n');
    git('add', 'apps/daemon/src/cli.ts');
    git('commit', '--quiet', '-m', 'daemon change');
    const daemonSha = git('rev-parse', 'HEAD').trim();
    const res = runnerSourcesChanged({ baseSha, sha: daemonSha, git });
    assert.equal(res.changed, true);
    assert.deepEqual(res.files, ['apps/daemon/src/cli.ts']);

    // The daemon bundles @cairn/oar-runtime, so an OAR adapter fix alone must ship a runner.
    writeFileSync(join(dir, 'packages/oar-runtime/src/adapter.ts'), 'export const a = 2;\n');
    git('add', 'packages/oar-runtime/src/adapter.ts');
    git('commit', '--quiet', '-m', 'oar runtime change');
    const oarSha = git('rev-parse', 'HEAD').trim();
    const oar = runnerSourcesChanged({ baseSha: daemonSha, sha: oarSha, git });
    assert.equal(oar.changed, true);
    assert.deepEqual(oar.files, ['packages/oar-runtime/src/adapter.ts']);
  });
});

test('decideRunnerRelease enforces green CI, skips same-SHA and non-runner diffs on workflow_run, and forces on workflow_dispatch', async () => {
  const { decideRunnerRelease } = await import('./runner-release-decide.mjs');
  const sha = 'a'.repeat(40);
  const otherSha = 'b'.repeat(40);

  assert.equal(
    decideRunnerRelease({
      sha,
      currentRunnerSha: otherSha,
      verdict: { action: 'block', reason: 'red check' },
      changed: true,
      eventName: 'workflow_run',
    }).release,
    false,
  );
  assert.equal(
    decideRunnerRelease({
      sha,
      currentRunnerSha: sha,
      verdict: { action: 'release' },
      changed: false,
      eventName: 'workflow_run',
    }).release,
    false,
  );
  assert.equal(
    decideRunnerRelease({
      sha,
      currentRunnerSha: otherSha,
      verdict: { action: 'release' },
      changed: false,
      eventName: 'workflow_run',
    }).release,
    false,
  );
  assert.equal(
    decideRunnerRelease({
      sha,
      currentRunnerSha: otherSha,
      verdict: { action: 'release' },
      changed: true,
      eventName: 'workflow_run',
    }).release,
    true,
  );
  assert.equal(
    decideRunnerRelease({
      sha,
      currentRunnerSha: sha,
      verdict: { action: 'release' },
      changed: false,
      eventName: 'workflow_dispatch',
    }).release,
    true,
  );
  assert.equal(
    decideRunnerRelease({
      sha,
      currentRunnerSha: sha,
      verdict: { action: 'wait', reason: 'no push ci' },
      changed: true,
      eventName: 'workflow_dispatch',
    }).release,
    false,
  );
});

test('release-manifest --runner-only writes runner-latest.json with tag, sha, and publishedAt without desktop archives', (t) => {
  const dir = makeTestTempDir('runner-manifest-only-');
  t.after(() => releaseTestTempDir(dir));
  const archives = [
    'cairn-runner-0.1.1250-linux-x64.tar.gz',
    'cairn-runner-0.1.1250-darwin-arm64.tar.gz',
    'cairn-runner-0.1.1250-darwin-x64.tar.gz',
    'cairn-runner-0.1.1250-win-x64.zip',
  ];
  for (const name of archives) {
    writeFileSync(join(dir, name), `payload-${name}`);
  }
  const sha = 'c'.repeat(40);
  execFileSync(
    process.execPath,
    [
      resolve(repoRoot, 'scripts/ops/release/release-manifest.mjs'),
      '0.1.1250',
      dir,
      '--runner-only',
      '--tag',
      'runner-artifacts',
      '--sha',
      sha,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(existsSync(join(dir, 'desktop-latest.json')), false);
  const protocolSource = readFileSync(
    resolve(repoRoot, 'packages/shared/src/protocol/runner-protocol.ts'),
    'utf8',
  );
  const expectedProtocol = Number.parseInt(
    protocolSource.match(/export\s+const\s+RUNNER_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/)[1],
    10,
  );
  const manifest = JSON.parse(readFileSync(join(dir, 'runner-latest.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.1250');
  assert.equal(manifest.protocol, expectedProtocol);
  assert.equal(manifest.tag, 'runner-artifacts');
  assert.equal(manifest.sha, sha);
  assert.ok(typeof manifest.publishedAt === 'string' && manifest.publishedAt.length > 0);
  assert.deepEqual(Object.keys(manifest.files), [
    'darwin-arm64',
    'darwin-x64',
    'linux-x64',
    'win-x64',
  ]);
});

test('runner-release.yml pins actions, keeps read-only top permissions, uses distinct concurrency group, and never touches desktop-v*', () => {
  assert.equal(existsSync(workflowPath), true);
  const raw = readFileSync(workflowPath, 'utf8');
  const wf = parse(raw);

  assert.deepEqual(wf.on.push.branches, ['main']);
  assert.ok(Array.isArray(wf.on.push.paths) && wf.on.push.paths.length > 0);
  assert.ok(wf.on.push.paths.includes('apps/daemon/**'));
  assert.ok(wf.on.push.paths.includes('.github/workflows/runner-release.yml'));
  assert.ok('workflow_dispatch' in wf.on);
  assert.deepEqual(wf.permissions, { contents: 'read' });
  assert.deepEqual(wf.concurrency, {
    group: 'runner-release',
    'cancel-in-progress': false,
  });

  for (const [jobName, job] of Object.entries(wf.jobs)) {
    if (jobName === 'publish') {
      assert.equal(job.permissions?.contents, 'write');
    } else {
      assert.notEqual(
        job.permissions?.contents,
        'write',
        `${jobName} must not have contents: write`,
      );
    }
    for (const step of job.steps ?? []) {
      if (typeof step.uses === 'string') {
        assert.match(
          step.uses,
          /^[^@]+@[0-9a-f]{40}$/,
          `${jobName}: ${step.uses} must be SHA-pinned`,
        );
      }
    }
  }

  for (const jobName of [
    'package-linux-x64',
    'package-darwin-arm64',
    'package-darwin-x64',
    'package-win-x64',
  ]) {
    assert.ok(wf.jobs[jobName], `missing job ${jobName}`);
    const runText = wf.jobs[jobName].steps.map((s) => s.run ?? '').join('\n');
    assert.match(runText, /stage-runner/);
    assert.match(runText, /check-runner-runtime\.mjs/);
    assert.match(runText, /--help/);
    assert.doesNotMatch(runText, /electron-builder/);
  }

  const publishText = wf.jobs.publish.steps.map((s) => s.run ?? '').join('\n');
  assert.match(publishText, /runner-artifacts/);
  assert.match(publishText, /--runner-only/);
  assert.doesNotMatch(raw, /gh release delete\b/);
  assert.doesNotMatch(raw, /desktop-v/);
});

test('runner-release-decide CLI forces rebuild on workflow_dispatch with blank INPUT_SHA and skips same SHA on workflow_run', (t) => {
  const dir = makeTestTempDir('runner-decide-cli-');
  t.after(() => releaseTestTempDir(dir));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '--quiet');
  git('config', 'user.name', 'Runner Test');
  git('config', 'user.email', 'runner@example.com');
  writeFileSync(join(dir, 'file.txt'), 'hello\n');
  git('add', 'file.txt');
  git('commit', '--quiet', '-m', 'init');
  const headSha = git('rev-parse', 'HEAD').trim();

  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const manifestJson = JSON.stringify({
    version: '0.1.1200',
    tag: 'runner-artifacts',
    sha: headSha,
    files: {},
  });
  const ghScript = [
    '#!/bin/sh',
    'case "$*" in',
    '  *"branches/main"*) printf \'{"commit":{"sha":"%s"}}\\n\' "$HEAD_SHA" ;;',
    '  *"releases?per_page=100&page=1"*) printf \'[{"tag_name":"desktop-v0.1.1200","draft":false,"prerelease":false}]\\n\' ;;',
    '  *"releases?per_page=100&page="*) printf \'[]\\n\' ;;',
    '  *"releases/tags/runner-artifacts"*) printf \'{"assets":[{"id":42,"name":"runner-latest.json"}]}\\n\' ;;',
    '  *"releases/assets/42"*) printf \'%s\\n\' "$MANIFEST_JSON" ;;',
    '  *"workflows/ci.yml/runs"*"&page=1") printf \'{"workflow_runs":[{"id":1,"event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}]}\\n\' ;;',
    '  *"workflows/ci.yml/runs"*) printf \'{"workflow_runs":[]}\\n\' ;;',
    '  *"actions/runs/1/attempts/1/jobs"*"&page=1") printf \'{"jobs":[{"name":"check","conclusion":"success"}]}\\n\' ;;',
    '  *"actions/runs/1/attempts/1/jobs"*) printf \'{"jobs":[]}\\n\' ;;',
    '  *"actions/runs/1"*) printf \'{"id":1,"run_attempt":1,"status":"completed","conclusion":"success","head_sha":"%s","event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}\\n\' "$HEAD_SHA" ;;',
    "  *) printf '{}\\n' ;;",
    'esac',
  ].join('\n');
  writeFileSync(join(bin, 'gh'), ghScript, { mode: 0o755 });

  const scriptPath = resolve(repoRoot, 'scripts/ops/release/runner-release-decide.mjs');
  const runCli = (eventName) =>
    execFileSync(process.execPath, [scriptPath, headSha], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GATE_REPO: 'o/r',
        EVENT_NAME: eventName,
        INPUT_SHA: '',
        HEAD_SHA: headSha,
        MANIFEST_JSON: manifestJson,
      },
    });

  const dispatchOut = runCli('workflow_dispatch');
  assert.match(dispatchOut, /^release=true$/m);
  assert.match(dispatchOut, new RegExp(`^sha=${headSha}$`, 'm'));
  assert.match(dispatchOut, /^version=0\.1\.1201$/m);

  const workflowRunOut = runCli('workflow_run');
  assert.match(workflowRunOut, /^release=false$/m);
  assert.match(workflowRunOut, /^version=$/m);
});

test('runner-release-decide falls back along first-parent when tip is in_progress and releases earlier green commit even without runnerManifest', (t) => {
  const dir = makeTestTempDir('runner-decide-fallback-');
  t.after(() => releaseTestTempDir(dir));
  const git = (env, ...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  git({}, 'init', '--quiet');
  git({}, 'config', 'user.name', 'Runner Test');
  git({}, 'config', 'user.email', 'runner@example.com');
  mkdirSync(join(dir, 'apps/daemon/src'), { recursive: true });
  writeFileSync(join(dir, 'apps/daemon/src/cli.ts'), 'export const v = 1;\n');
  git({}, 'add', '.');
  git({}, 'commit', '--quiet', '-m', 'base runner');
  const baseSha = git({}, 'rev-parse', 'HEAD').trim();

  const staleSec = Math.floor(Date.now() / 1000) - 80 * 3600;
  const staleEnv = {
    GIT_AUTHOR_DATE: `${staleSec} +0000`,
    GIT_COMMITTER_DATE: `${staleSec} +0000`,
  };
  writeFileSync(join(dir, 'apps/daemon/src/cli.ts'), 'export const v = 2;\n');
  git(staleEnv, 'add', '.');
  git(staleEnv, 'commit', '--quiet', '-m', 'stale runner change (>72h)');
  const staleSha = git({}, 'rev-parse', 'HEAD').trim();

  writeFileSync(join(dir, 'apps/daemon/src/cli.ts'), 'export const v = 3;\n');
  git({}, 'add', '.');
  git({}, 'commit', '--quiet', '-m', 'fresh green runner change');
  const olderGreenSha = git({}, 'rev-parse', 'HEAD').trim();

  writeFileSync(join(dir, 'apps/daemon/src/cli.ts'), 'export const v = 4;\n');
  git({}, 'add', '.');
  git({}, 'commit', '--quiet', '-m', 'tip still running');
  const tipSha = git({}, 'rev-parse', 'HEAD').trim();

  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const ghScript = [
    '#!/bin/sh',
    'case "$*" in',
    '  *"releases?per_page=100&page=1"*) printf \'[{"tag_name":"desktop-v0.1.1200","draft":false,"prerelease":false}]\\n\' ;;',
    '  *"releases?per_page=100&page="*) printf \'[]\\n\' ;;',
    '  *"releases/tags/runner-artifacts"*)',
    '    if [ -n "$MANIFEST_JSON" ]; then printf \'{"assets":[{"id":42,"name":"runner-latest.json"}]}\\n\'; else printf \'Not Found (HTTP 404)\\n\' >&2; exit 1; fi ;;',
    '  *"releases/assets/42"*) printf \'%s\\n\' "$MANIFEST_JSON" ;;',
    '  *"workflows/ci.yml/runs"*"head_sha=$TIP_SHA"*"&page=1") printf \'{"workflow_runs":[{"id":20,"event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}]}\\n\' ;;',
    '  *"workflows/ci.yml/runs"*"head_sha=$OLDER_SHA"*"&page=1") printf \'{"workflow_runs":[{"id":19,"event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}]}\\n\' ;;',
    '  *"workflows/ci.yml/runs"*"head_sha=$STALE_SHA"*"&page=1") printf \'{"workflow_runs":[{"id":18,"event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}]}\\n\' ;;',
    '  *"workflows/ci.yml/runs"*) printf \'{"workflow_runs":[]}\\n\' ;;',
    '  *"actions/runs/20"*) printf \'{"id":20,"run_attempt":1,"status":"in_progress","conclusion":null,"head_sha":"%s","event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}\\n\' "$TIP_SHA" ;;',
    '  *"actions/runs/19/attempts/1/jobs"*"&page=1") printf \'{"jobs":[{"name":"check","conclusion":"success"}]}\\n\' ;;',
    '  *"actions/runs/19/attempts/1/jobs"*) printf \'{"jobs":[]}\\n\' ;;',
    '  *"actions/runs/19"*) printf \'{"id":19,"run_attempt":1,"status":"completed","conclusion":"success","head_sha":"%s","event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}\\n\' "$OLDER_SHA" ;;',
    '  *"actions/runs/18/attempts/1/jobs"*"&page=1") printf \'{"jobs":[{"name":"check","conclusion":"success"}]}\\n\' ;;',
    '  *"actions/runs/18/attempts/1/jobs"*) printf \'{"jobs":[]}\\n\' ;;',
    '  *"actions/runs/18"*) printf \'{"id":18,"run_attempt":1,"status":"completed","conclusion":"success","head_sha":"%s","event":"merge_group","head_branch":"gh-readonly-queue/main/pr-1-aaaa"}\\n\' "$STALE_SHA" ;;',
    "  *) printf '{}\\n' ;;",
    'esac',
  ].join('\n');
  writeFileSync(join(bin, 'gh'), ghScript, { mode: 0o755 });

  const scriptPath = resolve(repoRoot, 'scripts/ops/release/runner-release-decide.mjs');
  const runCli = (eventName, manifest) =>
    execFileSync(process.execPath, [scriptPath, tipSha], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GATE_REPO: 'o/r',
        EVENT_NAME: eventName,
        INPUT_SHA: '',
        TIP_SHA: tipSha,
        OLDER_SHA: olderGreenSha,
        STALE_SHA: staleSha,
        MANIFEST_JSON: manifest ? JSON.stringify(manifest) : '',
      },
    });

  // 1. workflow_run with manifest at baseSha: tip is in_progress, selects olderGreenSha
  const withManifest = runCli('workflow_run', {
    version: '0.1.1200',
    tag: 'runner-artifacts',
    sha: baseSha,
    files: {},
  });
  assert.match(withManifest, /^release=true$/m);
  assert.match(withManifest, new RegExp(`^sha=${olderGreenSha}$`, 'm'));
  assert.match(withManifest, /^version=0\.1\.1201$/m);

  // 2. workflow_run with NO runnerManifest (404) even when desktop-v0.1.1200 tag is absent in git
  const withoutManifest = runCli('workflow_run', null);
  assert.match(withoutManifest, /^release=true$/m);
  assert.match(withoutManifest, new RegExp(`^sha=${olderGreenSha}$`, 'm'));

  // 3. workflow_dispatch with blank INPUT_SHA when tip is in_progress also falls back to olderGreenSha
  const dispatchFallback = runCli('workflow_dispatch', {
    version: '0.1.1200',
    tag: 'runner-artifacts',
    sha: baseSha,
    files: {},
  });
  assert.match(dispatchFallback, /^release=true$/m);
  assert.match(dispatchFallback, new RegExp(`^sha=${olderGreenSha}$`, 'm'));

  // 4. When only stale (>72h) commit is green and manifest is at baseSha: workflow_run skips it, workflow_dispatch allows it
  const runStaleOnly = (eventName) =>
    execFileSync(process.execPath, [scriptPath, tipSha], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GATE_REPO: 'o/r',
        EVENT_NAME: eventName,
        INPUT_SHA: '',
        TIP_SHA: tipSha,
        OLDER_SHA: '0'.repeat(40),
        STALE_SHA: staleSha,
        MANIFEST_JSON: JSON.stringify({
          version: '0.1.1200',
          tag: 'runner-artifacts',
          sha: baseSha,
          files: {},
        }),
      },
    });
  assert.match(runStaleOnly('workflow_run'), /^release=false$/m);
  const dispatchStale = runStaleOnly('workflow_dispatch');
  assert.match(dispatchStale, /^release=true$/m);
  assert.match(dispatchStale, new RegExp(`^sha=${staleSha}$`, 'm'));
});
