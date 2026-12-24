import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';

const WATCH = join(import.meta.dirname, 'deploy-watch.sh');

test('deploy-watch waits 900s (15m) after the last deploy', (t) => {
  const home = makeTestTempDir('deploy-watch-interval-');
  t.after(() => releaseTestTempDir(home));
  const state = join(home, '.local', 'state', 'cairn-deploy');
  const appRoot = join(home, 'cairn-server');
  const dataDir = join(home, '.cairn-server', 'server');
  const bin = join(home, 'bin');
  for (const dir of [state, join(home, 'deploy-build'), appRoot, dataDir, bin]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(join(home, 'deploy-build', 'scripts', 'ops', 'deploy'), { recursive: true });
  writeFileSync(
    join(home, 'deploy-build', 'scripts', 'ops', 'deploy', 'install-host-units.sh'),
    'exit 0\n',
  );
  writeFileSync(join(appRoot, 'DEPLOYED_SHA'), `${'0'.repeat(40)}\n`);
  execFileSync('sqlite3', [join(dataDir, 'server.db'), 'create table if not exists t(x int);']);

  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
case "$*" in
  *"rev-parse origin/main"*) echo "${'1'.repeat(40)}" ;;
  *rev-parse*) echo "${'0'.repeat(40)}" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const runWatch = (ageMs) => {
    writeFileSync(
      join(state, 'deployed.json'),
      JSON.stringify({
        sha: '0'.repeat(40),
        result: 'deployed',
        at: new Date(Date.now() - ageMs).toISOString(),
      }),
    );
    return spawnSync('bash', [WATCH], {
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home },
      encoding: 'utf8',
      timeout: 10_000,
    });
  };

  const within15m = runWatch(800_000);
  assert.equal(within15m.status, 0, within15m.stderr + within15m.stdout);
  assert.match(within15m.stdout, /min-interval \(\d+s < 900s\)/);

  const past15m = runWatch(950_000);
  assert.equal(past15m.status, 0, past15m.stderr + past15m.stdout);
  assert.doesNotMatch(past15m.stdout, /min-interval/);
});
