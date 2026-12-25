import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import {
  groupUnits,
  managedMarker,
  missingForUnits,
  missingTreePaths,
  REPO_ROOT,
  referencedTreePaths,
  staleUnits,
  TEMPLATE_DIR,
  unregisteredTreeUnits,
} from './host-units.mjs';

const SYSTEM_PATH = process.env.PATH;

test('the unit paths from the 2026-12-20 incident are caught against the current tree', () => {
  const dir = makeTestTempDir('host-units-incident-');
  try {
    writeFileSync(
      join(dir, 'cairn-self-deploy.service'),
      '[Service]\nExecStart=/bin/bash %h/deploy-build/scripts/ops/deploy-watch.sh\n',
    );
    writeFileSync(
      join(dir, 'cairn-placement-alarm.service'),
      '[Service]\nExecStart=/usr/bin/env node /home/alice/deploy-build/scripts/ops/placement.mjs --check-alarm\n',
    );
    assert.deepEqual(missingTreePaths(dir, REPO_ROOT), [
      { unit: 'cairn-placement-alarm.service', path: 'scripts/ops/placement.mjs' },
      { unit: 'cairn-self-deploy.service', path: 'scripts/ops/deploy-watch.sh' },
    ]);
  } finally {
    releaseTestTempDir(dir);
  }
});

test('every repo path a deploy-build host unit runs exists in this tree', () => {
  assert.ok(readdirSync(TEMPLATE_DIR).length > 0);
  assert.deepEqual(missingTreePaths(TEMPLATE_DIR, REPO_ROOT), []);
});

test('the templates cover the units that run from deploy-build', () => {
  const names = readdirSync(TEMPLATE_DIR).filter((name) => name.endsWith('.service'));
  for (const name of names) {
    assert.ok(referencedTreePaths(readFileSync(join(TEMPLATE_DIR, name), 'utf8')).length > 0, name);
  }
  assert.equal(names.includes('cairn-self-deploy.service'), false);
  assert.ok(names.includes('cairn-placement-alarm.service'));
});

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: SYSTEM_PATH,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

function seedTree(tree, watchPath) {
  const ops = join(tree, 'scripts/ops/deploy');
  mkdirSync(join(tree, 'infra/systemd/deploy-build'), { recursive: true });
  mkdirSync(ops, { recursive: true });
  for (const name of ['host-units.mjs', 'install-host-units.sh', 'reapply-host-units.sh']) {
    writeFileSync(join(ops, name), readFileSync(join(REPO_ROOT, 'scripts/ops/deploy', name)));
  }
  writeFileSync(
    join(tree, 'infra/systemd/deploy-build/cairn-self-deploy.service'),
    `[Service]\nEnvironmentFile=@ENV_FILE@\nExecStart=/bin/bash %h/deploy-build/${watchPath}\n`,
  );
  writeFileSync(join(tree, watchPath), '#!/bin/bash\n');
}

test('the installed units follow a move, and a move that strands them is refused with the unit and path named', () => {
  const home = makeTestTempDir('host-units-follow-');
  try {
    const tree = join(home, 'deploy-build');
    mkdirSync(tree);
    git(tree, 'init', '-q');
    seedTree(tree, 'scripts/ops/deploy/deploy-watch.sh');
    writeFileSync(join(home, 'deploy.env'), '');
    git(tree, 'add', '-A');
    git(tree, 'commit', '-qm', 'a');
    const env = { PATH: SYSTEM_PATH, HOME: home };
    const unitDir = join(home, '.config/systemd/user');
    const installed = () => readFileSync(join(unitDir, 'cairn-self-deploy.service'), 'utf8');
    execFileSync(
      'bash',
      [
        join(tree, 'scripts/ops/deploy/install-host-units.sh'),
        '--group',
        'deploy-build',
        '--env-file',
        join(home, 'deploy.env'),
        '--no-load',
      ],
      { env },
    );
    assert.match(installed(), /deploy\/deploy-watch\.sh/);
    assert.match(installed(), new RegExp(`EnvironmentFile=${join(home, 'deploy.env')}`));

    git(tree, 'mv', 'scripts/ops/deploy/deploy-watch.sh', 'scripts/ops/deploy-watch-moved.sh');
    writeFileSync(
      join(tree, 'infra/systemd/deploy-build/cairn-self-deploy.service'),
      '[Service]\nEnvironmentFile=@ENV_FILE@\nExecStart=/bin/bash %h/deploy-build/scripts/ops/deploy-watch-moved.sh\n',
    );
    git(tree, 'add', '-A');
    git(tree, 'commit', '-qm', 'b moves the watcher with its unit');
    const moved = git(tree, 'rev-parse', 'HEAD');
    const reapply = (args) =>
      spawnSync('bash', [join(tree, 'scripts/ops/deploy/reapply-host-units.sh'), tree, ...args], {
        env,
        encoding: 'utf8',
      });
    let result = reapply([git(tree, 'rev-parse', 'HEAD~1'), '--no-load']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(installed(), /scripts\/ops\/deploy-watch-moved\.sh/);

    git(tree, 'mv', 'scripts/ops/deploy-watch-moved.sh', 'scripts/ops/deploy/stranded.sh');
    git(tree, 'commit', '-qm', 'c moves the script and forgets its unit');
    result = reapply([moved, '--no-load']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cairn-self-deploy\.service/);
    assert.match(result.stderr, /scripts\/ops\/deploy-watch-moved\.sh/);
    assert.equal(
      git(tree, 'rev-parse', 'HEAD'),
      moved,
      'the checkout goes back to the last commit the units match',
    );
    assert.match(installed(), /deploy-watch-moved\.sh/);
  } finally {
    releaseTestTempDir(home);
  }
});

test('the four eval script moves of 2026-12-20 are caught, and the eval units run only existing paths', () => {
  const dir = makeTestTempDir('host-units-eval-incident-');
  try {
    const old = [
      'self-use-scorecard.mjs',
      'agent-soak-fuzz.mjs',
      'desktop-idle-cost.mjs',
      'unknown-bugs-runner.mjs',
    ];
    const files = old.map((name, index) => {
      const file = join(dir, `cairn-eval-${index}.service`);
      writeFileSync(
        file,
        `[Service]\nExecStart=/usr/local/bin/node %h/cairn-eval/repo/scripts/ops/${name}\n`,
      );
      return file;
    });
    assert.deepEqual(
      missingForUnits(files, REPO_ROOT).map(({ path }) => path),
      old.map((name) => `scripts/ops/${name}`),
    );
  } finally {
    releaseTestTempDir(dir);
  }
  assert.deepEqual(missingForUnits(groupUnits('eval'), REPO_ROOT), []);
});

test('every infra unit that runs repo code is registered with an installer group', () => {
  assert.deepEqual(unregisteredTreeUnits(), []);
});

test('an eval unit whose path is gone is refused and the installed unit stays as it was', () => {
  const home = makeTestTempDir('host-units-eval-refuse-');
  try {
    const tree = join(home, 'tree');
    const unitDir = join(home, 'units');
    mkdirSync(unitDir);
    mkdirSync(join(tree, 'infra/systemd'), { recursive: true });
    mkdirSync(join(tree, 'scripts/ops/deploy'), { recursive: true });
    for (const name of ['host-units.mjs', 'install-host-units.sh']) {
      writeFileSync(
        join(tree, 'scripts/ops/deploy', name),
        readFileSync(join(REPO_ROOT, 'scripts/ops/deploy', name)),
      );
    }
    for (const unit of groupUnits('eval')) {
      const text = readFileSync(unit, 'utf8').replace(
        /scripts\/ops\/verify\//g,
        'scripts/ops/gone/',
      );
      writeFileSync(join(tree, 'infra/systemd', unit.split('/').pop()), text);
    }
    const installed = join(unitDir, 'cairn-agent-soak.service');
    writeFileSync(installed, 'previous\n');
    const result = spawnSync(
      'bash',
      [
        join(tree, 'scripts/ops/deploy/install-host-units.sh'),
        '--group',
        'eval',
        '--unit-dir',
        unitDir,
        '--no-load',
      ],
      { env: { PATH: SYSTEM_PATH, HOME: home }, encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /cairn-agent-soak\.service: scripts\/ops\/gone\/agent-soak-fuzz\.mjs/,
    );
    assert.equal(readFileSync(installed, 'utf8'), 'previous\n');
  } finally {
    releaseTestTempDir(home);
  }
});

test('install-host-units marks installed units and disables/removes units dropped from the group without touching unrelated units', () => {
  const home = makeTestTempDir('host-units-prune-');
  try {
    const tree = join(home, 'tree');
    const unitDir = join(home, 'units');
    const binDir = join(home, 'bin');
    const callLog = join(home, 'systemctl.log');
    mkdirSync(unitDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(tree, 'infra/systemd/deploy-build'), { recursive: true });
    mkdirSync(join(tree, 'scripts/ops/deploy'), { recursive: true });
    for (const name of ['host-units.mjs', 'install-host-units.sh']) {
      writeFileSync(
        join(tree, 'scripts/ops/deploy', name),
        readFileSync(join(REPO_ROOT, 'scripts/ops/deploy', name)),
      );
    }
    writeFileSync(join(home, 'deploy.env'), '');
    writeFileSync(join(tree, 'scripts/ops/deploy/deploy-watch.sh'), '#!/bin/bash\n');
    writeFileSync(join(tree, 'scripts/ops/deploy/old-probe.sh'), '#!/bin/bash\n');
    writeFileSync(
      join(tree, 'infra/systemd/deploy-build/cairn-self-deploy.service'),
      '[Service]\nEnvironmentFile=@ENV_FILE@\nExecStart=/bin/bash %h/deploy-build/scripts/ops/deploy/deploy-watch.sh\n',
    );
    writeFileSync(
      join(tree, 'infra/systemd/deploy-build/cairn-old-probe.service'),
      '[Service]\nExecStart=/bin/bash %h/deploy-build/scripts/ops/deploy/old-probe.sh\n',
    );
    writeFileSync(
      join(tree, 'infra/systemd/deploy-build/cairn-old-probe.timer'),
      '[Timer]\nOnCalendar=daily\nUnit=cairn-old-probe.service\n',
    );
    writeFileSync(
      join(unitDir, 'cairn-server.service'),
      '[Service]\nExecStart=/usr/local/bin/node /home/alice/cairn-server/dist/index.mjs\n',
    );
    writeFileSync(
      join(unitDir, 'rex.service'),
      '[Service]\nExecStart=/home/alice/.local/bin/rex server run\n',
    );
    writeFileSync(
      join(binDir, 'systemctl'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${callLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const env = { PATH: `${binDir}:${SYSTEM_PATH}`, HOME: home };
    const install = () =>
      spawnSync(
        'bash',
        [
          join(tree, 'scripts/ops/deploy/install-host-units.sh'),
          '--group',
          'deploy-build',
          '--env-file',
          join(home, 'deploy.env'),
          '--unit-dir',
          unitDir,
        ],
        { env, encoding: 'utf8' },
      );

    let res = install();
    assert.equal(res.status, 0, res.stderr);
    assert.match(
      readFileSync(join(unitDir, 'cairn-self-deploy.service'), 'utf8'),
      new RegExp(`^${managedMarker('deploy-build')}$`, 'm'),
    );
    assert.equal(existsSync(join(unitDir, 'cairn-old-probe.timer')), true);
    assert.equal(existsSync(join(unitDir, 'cairn-old-probe.service')), true);

    writeFileSync(callLog, '');
    const rmOld = spawnSync('rm', [
      join(tree, 'infra/systemd/deploy-build/cairn-old-probe.service'),
      join(tree, 'infra/systemd/deploy-build/cairn-old-probe.timer'),
    ]);
    assert.equal(rmOld.status, 0);

    res = install();
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(join(unitDir, 'cairn-old-probe.timer')), false);
    assert.equal(existsSync(join(unitDir, 'cairn-old-probe.service')), false);
    assert.equal(existsSync(join(unitDir, 'cairn-self-deploy.service')), true);
    assert.equal(existsSync(join(unitDir, 'cairn-server.service')), true);
    assert.equal(existsSync(join(unitDir, 'rex.service')), true);
    const calls = readFileSync(callLog, 'utf8').trim().split('\n');
    const disableTimer = calls.indexOf('--user disable --now cairn-old-probe.timer');
    const disableService = calls.indexOf('--user disable --now cairn-old-probe.service');
    assert.ok(disableTimer >= 0, calls.join('\n'));
    assert.ok(disableService > disableTimer, calls.join('\n'));
    assert.ok(calls.includes('--user daemon-reload'), calls.join('\n'));
  } finally {
    releaseTestTempDir(home);
  }
});

test('staleUnits detects legacy unmarked eval units and their timers without touching unrelated units', () => {
  const home = makeTestTempDir('host-units-legacy-prune-');
  try {
    const unitDir = join(home, 'units');
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      join(unitDir, 'cairn-desktop-idle.service'),
      '[Service]\nExecStart=/usr/local/bin/node %h/cairn-eval/repo/scripts/ops/release/desktop-idle-cost.mjs\n',
    );
    writeFileSync(join(unitDir, 'cairn-desktop-idle.timer'), '[Timer]\nOnCalendar=daily\n');
    writeFileSync(
      join(unitDir, 'cairn-server.service'),
      '[Service]\nExecStart=/usr/local/bin/node /home/alice/cairn-server/dist/index.mjs\n',
    );
    writeFileSync(join(unitDir, 'cairn-custom.timer'), '[Timer]\nOnCalendar=daily\n');
    assert.deepEqual(staleUnits(unitDir, 'eval', REPO_ROOT), [
      'cairn-desktop-idle.timer',
      'cairn-desktop-idle.service',
    ]);
  } finally {
    releaseTestTempDir(home);
  }
});

test('retired server-host auto-deploy watcher, units, and CI artifact workflow are absent', () => {
  for (const rel of [
    '.github/workflows/server-artifact.yml',
    'infra/systemd/deploy-build/cairn-self-deploy.service',
    'infra/systemd/deploy-build/cairn-self-deploy.timer',
    'scripts/ops/deploy/deploy-watch.sh',
    'scripts/ops/deploy/deploy-self.sh',
    'scripts/ops/deploy/bootstrap-deploy.sh',
    'scripts/ops/deploy/fetch-server-artifact.mjs',
    'scripts/ops/deploy/stage-server-artifact.mjs',
  ]) {
    assert.equal(existsSync(join(REPO_ROOT, rel)), false, `${rel} should be removed`);
  }
});
