import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';

const DEPLOY = join(import.meta.dirname, 'deploy-self.sh');
const WATCH = join(import.meta.dirname, 'deploy-watch.sh');
const INSTALL = join(import.meta.dirname, 'install-self-deploy.sh');
const SYSTEM_PATH = '/usr/bin:/bin';
const NODE_BIN = dirname(process.execPath);
const OWNER_TOKEN = 'fixture-owner-token';
const ZERO = '0'.repeat(40);

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: SYSTEM_PATH,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: cwd,
    },
  }).trim();
}

function sqlite(db, sql) {
  return execFileSync('sqlite3', [db, sql], {
    encoding: 'utf8',
    env: { PATH: SYSTEM_PATH },
  }).trim();
}

function fakeTool(bin, name, body) {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o700);
}

function commit(work, message, files = {}, date = undefined) {
  writeFileSync(join(work, 'package.json'), '{"type":"module","packageManager":"pnpm@12.5.1"}\n');
  writeFileSync(
    join(work, 'pnpm-workspace.yaml'),
    'packages:\n  - apps/*\n\nallowBuilds:\n  esbuild: true\n',
  );
  writeFileSync(join(work, 'marker.txt'), `${message}\n`);
  mkdirSync(join(work, 'apps/server/src/db'), { recursive: true });
  writeFileSync(
    join(work, 'apps/server/src/db/client.ts'),
    `import { execFileSync } from 'node:child_process';
export function openDbWithHandle(path) {
  execFileSync('sqlite3', [path, "insert into __drizzle_migrations(hash) values ('rehearsed')"]);
  return { close() {} };
}
`,
  );
  writeFileSync(
    join(work, 'apps/server/build.mjs'),
    `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
if (!existsSync('src/index.ts')) throw new Error('Could not resolve "src/index.ts"');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.mjs', 'artifact:' + readFileSync('../../marker.txt', 'utf8'));
writeFileSync('dist/index.mjs.map', '{}');
writeFileSync(
  'dist/rehearse-migrations.mjs',
  "import { openDbWithHandle } from '../src/db/client.ts';\\nopenDbWithHandle(process.argv[2]).close();\\n",
);
writeFileSync('dist/photon_rs_bg.wasm', 'wasm');
const config = { external: ['better-sqlite3'] };
void config;
`,
  );
  mkdirSync(join(work, 'apps/server/src'), { recursive: true });
  writeFileSync(join(work, 'apps/server/src/index.ts'), 'export const ok = true;\n');
  mkdirSync(join(work, 'apps/daemon/src'), { recursive: true });
  writeFileSync(join(work, 'apps/daemon/src/cli.ts'), `// ${message}\n`);
  mkdirSync(join(work, 'apps/server/drizzle/meta'), { recursive: true });
  mkdirSync(join(work, 'scripts/ops'), { recursive: true });
  writeFileSync(join(work, 'scripts/ops/deploy-watch.sh'), '#!/usr/bin/env bash\nexit 0\n');
  writeFileSync(join(work, 'apps/server/drizzle/meta/_journal.json'), '{"entries":[]}');
  for (const [rel, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(work, rel)), { recursive: true });
    writeFileSync(join(work, rel), contents);
  }
  git(work, 'add', '.');
  execFileSync('git', ['commit', '-q', '-m', message], {
    cwd: work,
    env: {
      PATH: SYSTEM_PATH,
      HOME: work,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
  });
  return git(work, 'rev-parse', 'HEAD');
}

const MARKER = 'step_require_writer_generation_update';
const MARKER_SQL = `CREATE TRIGGER ${MARKER} BEFORE UPDATE ON step\nBEGIN SELECT cairn_step_write_generation(); END;\n`;
const MARKER_FILE = 'apps/server/drizzle/0300_step_marker.sql';

function writeRelease(releases, sha, label) {
  const release = join(releases, `${label}-${sha.slice(0, 12)}`);
  mkdirSync(join(release, 'dist'), { recursive: true });
  mkdirSync(join(release, 'web'), { recursive: true });
  mkdirSync(join(release, 'drizzle', 'meta'), { recursive: true });
  mkdirSync(join(release, 'node_modules', 'better-sqlite3'), { recursive: true });
  writeFileSync(join(release, 'dist', 'index.mjs'), `artifact:${sha}\n`);
  writeFileSync(join(release, 'dist', 'photon_rs_bg.wasm'), 'wasm');
  writeFileSync(join(release, 'web', 'index.html'), `<html>${sha}</html>`);
  writeFileSync(join(release, 'drizzle', 'meta', '_journal.json'), '{"entries":[]}');
  writeFileSync(join(release, 'node_modules', 'better-sqlite3', 'package.json'), '{}');
  writeFileSync(join(release, 'DEPLOYED_SHA'), `${sha}\n`);
  writeFileSync(join(release, 'tsnet-sidecar-fixture'), 'sidecar');
  return release;
}

async function fixture({
  claimedCoordinator = 0,
  claimedRunner = 0,
  claimedSession = 0,
  openComputerCalls = 0,
  journalMode = 'WAL',
} = {}) {
  const dir = makeTestTempDir('artifact-deploy-');
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const checkout = join(dir, 'deploy-build');
  const data = join(dir, '.cairn-server', 'server');
  const state = join(dir, '.local', 'state', 'cairn-deploy');
  const backups = join(state, 'backups');
  const releases = join(state, 'releases');
  const fake = join(dir, 'fake');
  const bin = join(dir, 'bin');
  const root = join(dir, 'cairn-server');
  const tokenFile = join(dir, '.cairn-server', 'token');
  for (const path of [work, data, fake, bin, releases]) mkdirSync(path, { recursive: true });
  writeFileSync(tokenFile, `CAIRN_TOKEN=${OWNER_TOKEN}\n`, { mode: 0o600 });
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(work, 'init', '-q', '-b', 'main');
  const previous = commit(work, 'previous');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', 'origin', 'main');
  git(dir, 'clone', '-q', origin, checkout);
  git(checkout, 'checkout', '-q', '--detach', previous);

  const previousRelease = writeRelease(releases, previous, 'previous');
  symlinkSync(previousRelease, root, 'dir');

  const db = join(data, 'server.db');
  sqlite(
    db,
    `pragma journal_mode=${journalMode};
     create table step(id text primary key, kind text default 'build', status text, machineId text, note text);
     create table machine(id text primary key, name text, lastSeenAt integer, maxConcurrent integer default 1);
     create table deploy_lease(id text primary key, owner text not null, status text not null, expiresAt integer not null);
     create table computer_call(id text primary key, tool text not null, state text not null);
     create table __drizzle_migrations(id integer primary key, hash text);
     insert into machine values ('m1', 'fixture', 0, 1);
     insert into __drizzle_migrations(hash) values ('m0');`,
  );
  for (let i = 0; i < claimedCoordinator; i++)
    sqlite(db, `insert into step values ('c${i}', 'chief', 'claimed', null, null)`);
  for (let i = 0; i < claimedRunner; i++)
    sqlite(db, `insert into step values ('r${i}', 'build', 'claimed', 'm1', null)`);
  for (let i = 0; i < claimedSession; i++)
    sqlite(db, `insert into step values ('s${i}', 'session', 'claimed', null, null)`);
  for (let i = 0; i < openComputerCalls; i++)
    sqlite(db, `insert into computer_call values ('cc${i}', 'click', 'running')`);

  fakeTool(
    bin,
    'npx',
    `echo "npx $* @ $(pwd)" >> "${fake}/npx.log"
if [[ "$*" == *install* ]]; then
  if [ -f "${fake}/fail-install-$(basename "$(pwd)")" ] || [ -f "${fake}/fail-install-$(git rev-parse HEAD 2>/dev/null || true)" ]; then
    echo "simulated install failure" >&2
    exit 1
  fi
  mkdir -p node_modules/tsx apps/server/node_modules/better-sqlite3/lib
  printf '{"type":"module","exports":"./index.mjs"}' > node_modules/tsx/package.json
  printf 'export {};\n' > node_modules/tsx/index.mjs
  printf '{"name":"better-sqlite3","version":"13.0.3"}' > apps/server/node_modules/better-sqlite3/package.json
  printf 'native fixture' > apps/server/node_modules/better-sqlite3/lib/native.fixture
fi
if [[ "$*" == *"@cairn/web"* && "$*" == *build* ]]; then
  mkdir -p apps/web/dist
  printf '<html>%s</html>' "$(cat marker.txt)" > apps/web/dist/index.html
fi
exit 0`,
  );

  writeFileSync(
    join(fake, 'lease-api.mjs'),
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const method = args.includes('-X') ? value('-X') : 'GET';
const sql = (query) => execFileSync('sqlite3', ['${db}', query], { encoding: 'utf8' }).trim();
const authorized = readFileSync(0, 'utf8').includes('header = "Authorization: Bearer ${OWNER_TOKEN}"');
appendFileSync('${fake}/lease-requests.log', method + ' ' + (authorized ? 'owner' : 'anonymous') + '\\n');
let status = 200;
let row = JSON.parse(sql("select json_object('owner',owner,'status',status,'expiresAt',expiresAt) from deploy_lease where id='server'") || '{"owner":null,"status":"accepting","expiresAt":0}');
if (!authorized) status = 401;
else if (method === 'DELETE' && row.owner === JSON.parse(value('--data-binary')).owner) {
  row = { ...row, status: 'accepting', expiresAt: 0 };
  sql("update deploy_lease set status='accepting',expiresAt=0 where id='server'");
} else if (method === 'PUT') {
  const body = JSON.parse(value('--data-binary'));
  row = { owner: body.owner, status: 'draining', expiresAt: Date.now() + body.ttlMs };
  sql("insert or replace into deploy_lease values ('server','" + row.owner + "','draining'," + row.expiresAt + ")");
}
writeFileSync(value('-o'), JSON.stringify(row));
process.stdout.write(String(status));
`,
  );

  fakeTool(
    bin,
    'curl',
    `url="\${@: -1}"
if [[ "$url" == */api/server/deploy/lease ]]; then
  [ ! -f "${fake}/lease-dead" ] || { printf 000; exit 0; }
  exec "${process.execPath}" "${fake}/lease-api.mjs" "$@"
fi
if [[ "$url" == */api/server/version ]]; then
  [ -f "${fake}/up" ] || exit 7
  auth=""
  [[ " $* " != *" -K "* ]] || auth="$(cat)"
  [[ "$auth" == *"Bearer ${OWNER_TOKEN}"* ]] || exit 22
  commit="$(cat "${fake}/version-commit" 2>/dev/null || head -c 7 "${root}/DEPLOYED_SHA")"
  printf '{"version":"1","commit":"%s"}' "$commit"
  exit 0
fi
if [ -f "${fake}/up" ]; then
  case "$url" in */app) printf 200 ;; */api/user/me) printf 401 ;; *) printf 404 ;; esac
else printf 000; fi`,
  );

  fakeTool(
    bin,
    'systemctl',
    `echo "$1 $2 $3 $4" >> "${fake}/service.log"
if [[ " $* " == *" stop "* ]]; then
  [ ! -f "${fake}/stop-fails" ] || exit 1
  rm -f "${fake}/up"
  sqlite3 "${db}" "pragma wal_checkpoint(truncate);" >/dev/null 2>&1 || true
  rm -f "${db}-shm" "${db}-wal"
fi
if [[ " $* " == *" start "* ]]; then
  sha=$(cat "${root}/DEPLOYED_SHA" 2>/dev/null || true)
  if [ -n "$sha" ] && [ ! -f "${fake}/broken-$sha" ]; then
    touch "${fake}/up"
  else rm -f "${fake}/up"; fi
  [ ! -f "${fake}/write-on-start-$sha" ] || sqlite3 "${db}" "insert into step values ('written-after', 'build', 'done', null, null)"
  printf '%s\\n' "$sha" >> "${fake}/server-starts.log"
  [ ! -f "${fake}/migrate-on-start-$sha.sql" ] || sqlite3 "${db}" < "${fake}/migrate-on-start-$sha.sql"
fi
exit 0`,
  );
  fakeTool(bin, 'nice', `printf '%s\\n' "$*" >> "${fake}/nice.log"\nshift 2\nexec "$@"`);
  fakeTool(
    bin,
    'sleep',
    `echo $(( $(cat "${fake}/clock" 2>/dev/null || echo 0) + 3600 )) > "${fake}/clock"`,
  );
  fakeTool(
    bin,
    'date',
    `if [ "$*" = +%s ]; then
  echo $(( $(PATH=${SYSTEM_PATH} date +%s) + $(cat "${fake}/clock" 2>/dev/null || echo 0) ))
else
  PATH=${SYSTEM_PATH} exec date "$@"
fi`,
  );
  writeFileSync(
    join(fake, 'gh.mjs'),
    `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const open = '${fake}/gh-open-issue';
appendFileSync('${fake}/gh.log', JSON.stringify(args) + '\\n');
if (args[0] === 'auth') process.exit(1);
if (args[0] === 'issue' && args[1] === 'list' && existsSync(open)) process.stdout.write(readFileSync(open, 'utf8'));
if (args[0] === 'issue' && args[1] === 'create') writeFileSync(open, '41\\n');
if (args[0] === 'issue' && args[1] === 'close') rmSync(open, { force: true });
`,
  );
  fakeTool(bin, 'gh', `exec "${process.execPath}" "${fake}/gh.mjs" "$@"`);

  const evidenceRequests = [];
  const evidenceState = new Map();
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture');
    evidenceRequests.push(`${url.pathname}${url.search}`);
    const requiredAuth = evidenceState.get('requireAuthorization');
    const onlyAnswer = evidenceState.get('onlyAnswer');
    const requestedSha = url.searchParams.get('head_sha');
    if (
      (requiredAuth && request.headers.authorization !== requiredAuth) ||
      (onlyAnswer && requestedSha && requestedSha !== onlyAnswer)
    ) {
      response.statusCode = 403;
      response.setHeader('x-ratelimit-remaining', '0');
      response.end('{"message":"API request budget exceeded"}');
      return;
    }
    const sha =
      url.searchParams.get('head_sha') ??
      url.pathname.match(/commits\/([0-9a-f]{40})\/check-runs/)?.[1];
    if (url.pathname.includes('/actions/workflows/ci.yml/runs')) {
      const override = url.searchParams.has('head_sha')
        ? evidenceState.get(`ci:${sha}`)
        : evidenceState.get(`ci-unfiltered:${url.searchParams.get('page') ?? '1'}`);
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          workflow_runs:
            override === undefined
              ? [
                  {
                    head_sha: sha,
                    head_branch: 'main',
                    event: 'push',
                    status: 'completed',
                    conclusion: 'success',
                  },
                ]
              : override,
        }),
      );
      return;
    }
    if (url.pathname.includes('/check-runs')) {
      const checks = evidenceState.get(`checks:${sha}`) ?? [
        { name: 'check', conclusion: 'success' },
      ];
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ check_runs: checks, total_count: checks.length }));
      return;
    }
    if (url.pathname.startsWith('/prebuilt/')) {
      const asset = url.pathname.slice('/prebuilt/'.length);
      const body = evidenceState.get(`prebuilt:${asset}`);
      if (body === undefined) {
        response.statusCode = 404;
        response.end('not found');
        return;
      }
      response.statusCode = 200;
      response.end(body);
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;

  const env = {
    PATH: `${bin}:${NODE_BIN}:${SYSTEM_PATH}`,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    CAIRN_GITHUB_API_BASE: apiBase,
    CAIRN_DEPLOY_ARTIFACT_BASE: `${apiBase}/prebuilt`,
    CAIRN_DEPLOY_TOKEN_FILE: tokenFile,
  };
  const run = (script, args = [], extra = {}) =>
    new Promise((resolve) => {
      const child = spawn('/bin/bash', [script, ...args], { env: { ...env, ...extra } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  const log = (name) =>
    existsSync(join(fake, name)) ? readFileSync(join(fake, name), 'utf8') : '';
  const close = () => {
    server.close();
    releaseTestTempDir(dir);
  };
  return {
    dir,
    work,
    checkout,
    data,
    db,
    state,
    backups,
    releases,
    fake,
    bin,
    root,
    previous,
    previousRelease,
    evidenceState,
    evidenceRequests,
    apiBase,
    env,
    run,
    log,
    close,
  };
}

function pushTarget(f, message = 'target', files = {}, date = undefined) {
  const sha = commit(f.work, message, files, date);
  git(f.work, 'push', '-q', 'origin', 'main');
  return sha;
}

function integrationLocalTarget(f, message = 'local target', files = {}) {
  if (git(f.work, 'branch', '--list', 'integration/local') === 'integration/local') {
    git(f.work, 'checkout', '-q', 'integration/local');
  } else {
    git(f.work, 'checkout', '-q', '-b', 'integration/local');
  }
  const sha = commit(f.work, message, files);
  git(f.work, 'checkout', '-q', 'main');
  return sha;
}

function runLocal(f, args, extra = {}) {
  return f.run(DEPLOY, args, { CAIRN_DEPLOY_LOCAL_REPO: f.work, ...extra });
}

function serviceLog(f) {
  return f.log('service.log');
}

test('refuses a malformed SHA and a SHA outside main before touching the service', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.run(DEPLOY, ['abc'])).status, 2);
    git(f.work, 'checkout', '-q', '-b', 'side');
    const side = commit(f.work, 'side');
    git(f.work, 'push', '-q', 'origin', 'side');
    const result = await f.run(DEPLOY, [side]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /not on origin\/main/);
    assert.equal(serviceLog(f), '');
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('admits only exact main push CI success with every required check green', async () => {
  for (const run of [
    null,
    { status: 'in_progress', conclusion: null },
    { conclusion: 'failure' },
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { head_sha: ZERO },
  ]) {
    const f = await fixture();
    try {
      const target = pushTarget(f);
      const success = {
        head_sha: target,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      };
      f.evidenceState.set(`ci:${target}`, run === null ? [] : [{ ...success, ...run }]);
      const result = await f.run(DEPLOY, [target]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /main push CI is not successful/);
      assert.equal(serviceLog(f), '');
    } finally {
      f.close();
    }
  }
  const f = await fixture();
  try {
    const target = pushTarget(f);
    f.evidenceState.set(`checks:${target}`, [
      { name: 'check', conclusion: 'failure' },
      { name: 'pack-smoke', conclusion: 'success' },
    ]);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /required check check is not green/);
    assert.equal(serviceLog(f), '');
  } finally {
    f.close();
  }
});

test('deploys a green target into an immutable release and records it', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'target');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const active = readlinkSync(f.root);
    assert.notEqual(active, f.previousRelease);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
    assert.match(readFileSync(join(f.root, 'dist', 'index.mjs'), 'utf8'), /artifact:target/);
    assert.ok(existsSync(join(f.root, 'web', 'index.html')));
    assert.ok(existsSync(join(f.root, 'drizzle', 'meta', '_journal.json')));
    assert.ok(existsSync(join(f.root, 'node_modules', 'better-sqlite3', 'lib', 'native.fixture')));
    assert.ok(existsSync(join(f.root, 'tsnet-sidecar-fixture')));
    assert.match(serviceLog(f), /stop/);
    assert.match(serviceLog(f), /start/);
    assert.match(f.log('lease-requests.log'), /PUT owner/);
    assert.match(f.log('lease-requests.log'), /DELETE owner/);
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.sha, target);
    assert.equal(record.previous, f.previous);
    assert.equal(record.result, 'deployed');
    assert.ok(readdirSync(f.backups).some((name) => name.endsWith('.db')));
    assert.ok(f.evidenceRequests.some((line) => line.includes(`head_sha=${target}`)));
  } finally {
    f.close();
  }
});

test('local mode requires the deploy token file before install or build work', async () => {
  const f = await fixture();
  try {
    const target = integrationLocalTarget(f, 'missing-token-local');
    const result = await runLocal(f, ['--local', target], { CAIRN_DEPLOY_TOKEN_FILE: '' });
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /~\/\.config\/cairn\/deploy\.env/);
    assert.equal(f.log('npx.log'), '');
    assert.equal(f.log('nice.log'), '');
    assert.equal(serviceLog(f), '');
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('local mode deploys an integration/local commit without CI evidence or a prebuilt fetch', async () => {
  const f = await fixture();
  try {
    const target = integrationLocalTarget(f, 'local-target');
    const result = await runLocal(f, ['--local', target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
    assert.equal(JSON.parse(readFileSync(join(f.state, 'deployed.json'), 'utf8')).sha, target);
    assert.equal(JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8')).sha, target);
    assert.deepEqual(f.evidenceRequests, []);
    assert.equal(
      readFileSync(join(f.state, 'hold'), 'utf8').split('\n')[0],
      `local-deploy ${target}`,
    );

    rmSync(join(f.state, 'hold'), { force: true });
    const again = await runLocal(f, ['--local', target, '--now']);
    assert.equal(again.status, 0, again.stderr + again.stdout);
    assert.match(again.stdout, /already deployed/);
    assert.equal(
      readFileSync(join(f.state, 'hold'), 'utf8').split('\n')[0],
      `local-deploy ${target}`,
    );
    assert.deepEqual(f.evidenceRequests, []);
  } finally {
    f.close();
  }
});

test('local mode refuses commits outside integration/local before touching the service', async () => {
  const f = await fixture();
  try {
    integrationLocalTarget(f, 'integration-base');
    git(f.work, 'checkout', '-q', '-b', 'side');
    const side = commit(f.work, 'side-only');
    const sideResult = await runLocal(f, ['--local', side]);
    assert.equal(sideResult.status, 2, sideResult.stderr + sideResult.stdout);
    assert.match(sideResult.stderr, /not on integration\/local/);

    git(f.work, 'checkout', '-q', 'main');
    const mainOnly = pushTarget(f, 'main-only');
    const mainResult = await runLocal(f, ['--local', mainOnly]);
    assert.equal(mainResult.status, 2, mainResult.stderr + mainResult.stdout);
    assert.match(mainResult.stderr, /not on integration\/local/);
    assert.equal(serviceLog(f), '');
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('local mode writes its hold on the without-a-restart path', async () => {
  const f = await fixture();
  try {
    const first = integrationLocalTarget(f, 'unchanged-local');
    const fresh = await runLocal(f, ['--local', first]);
    assert.equal(fresh.status, 0, fresh.stderr + fresh.stdout);
    const restarts = serviceLog(f).split('\n').filter(Boolean).length;
    assert.ok(restarts > 0, 'the first local deploy restarts the service');

    const second = integrationLocalTarget(f, 'unchanged-local', {
      'docs/note-about-the-same-build.md': 'doc\n',
    });
    const skipped = await runLocal(f, ['--local', second, '--now']);
    assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
    assert.equal(serviceLog(f).split('\n').filter(Boolean).length, restarts);
    assert.match(skipped.stdout, /without a restart/);
    assert.equal(
      readFileSync(join(f.state, 'hold'), 'utf8').split('\n')[0],
      `local-deploy ${second}`,
    );
  } finally {
    f.close();
  }
});

test('watcher keeps a local deploy hold until the sha reaches origin/main', async () => {
  const f = await fixture();
  try {
    const local = integrationLocalTarget(f, 'watched-local');
    const deployed = await runLocal(f, ['--local', local]);
    assert.equal(deployed.status, 0, deployed.stderr + deployed.stdout);
    pushTarget(f, 'newer-main');

    const held = await f.run(WATCH);
    assert.equal(held.status, 0, held.stderr + held.stdout);
    assert.ok(held.stdout.includes(`holding: local-deploy ${local}`), held.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), local);

    sqlite(f.db, "insert into step values ('active-after-hold', 'chief', 'claimed', null, null)");
    git(f.work, 'merge', '-q', '-s', 'ours', '--no-ff', '-m', 'merge local', 'integration/local');
    git(f.work, 'push', '-q', 'origin', 'main');
    const cleared = await f.run(WATCH);
    assert.equal(cleared.status, 0, cleared.stderr + cleared.stdout);
    assert.match(cleared.stdout, /cleared local deploy hold/);
    assert.ok(!existsSync(join(f.state, 'hold')));
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), local);
  } finally {
    f.close();
  }
});

test('local cadence skipping does not hide an off-branch target refusal', async () => {
  const f = await fixture({ claimedCoordinator: 1 });
  try {
    integrationLocalTarget(f, 'integration-base');
    const outside = pushTarget(f, 'main-only-active');
    const result = await runLocal(f, ['--local', outside]);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /not on integration\/local/);
    assert.doesNotMatch(result.stdout, /skipping auto deploy/);
    assert.equal(f.log('npx.log'), '');
    assert.equal(serviceLog(f), '');
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('local deploy defers before deployment work while Coordinator work is active', async () => {
  const f = await fixture({ claimedCoordinator: 1 });
  try {
    const target = integrationLocalTarget(f, 'blocked-local');
    const result = await runLocal(f, ['--local', target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(
      result.stdout,
      /skipping auto deploy while active work is running \(active=1\): step:c0/,
    );
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);
    assert.equal(readlinkSync(f.root), f.previousRelease);
    assert.deepEqual(f.evidenceRequests, []);
  } finally {
    f.close();
  }
});

test('local deploy observes the min-interval and --now bypasses it', async () => {
  const f = await fixture();
  try {
    const first = integrationLocalTarget(f, 'interval-first');
    const second = integrationLocalTarget(f, 'interval-second');
    const initial = await runLocal(f, ['--local', first]);
    assert.equal(initial.status, 0, initial.stderr + initial.stdout);
    const serviceLines = serviceLog(f).split('\n').filter(Boolean).length;

    const skipped = await runLocal(f, ['--local', second]);
    assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
    assert.match(skipped.stdout, /min-interval \(\d+s < 900s\)/);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), first);
    assert.equal(serviceLog(f).split('\n').filter(Boolean).length, serviceLines);

    const forced = await runLocal(f, ['--local', second, '--now']);
    assert.equal(forced.status, 0, forced.stderr + forced.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), second);
  } finally {
    f.close();
  }
});

test('interrupted building recovery does not replace the requested local target', async () => {
  const f = await fixture();
  try {
    const interrupted = integrationLocalTarget(f, 'interrupted-local-build');
    const requested = integrationLocalTarget(f, 'requested-local-build');
    mkdirSync(f.state, { recursive: true });
    writeFileSync(
      join(f.state, 'in-progress'),
      [
        'phase=building',
        `target=${interrupted}`,
        `previous=${f.previous}`,
        'snapshot=',
        'release=',
        `previous_release=${realpathSync(f.previousRelease)}`,
        'local=1',
        '',
      ].join('\n'),
    );

    const result = await runLocal(f, ['--local', requested]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), requested);
    assert.equal(
      readFileSync(join(f.state, 'hold'), 'utf8').split('\n')[0],
      `local-deploy ${requested}`,
    );
  } finally {
    f.close();
  }
});

test('switched recovery of a local deploy writes the missing local hold', async () => {
  const f = await fixture();
  try {
    const target = integrationLocalTarget(f, 'crashed-local-switched');
    const targetRelease = writeRelease(f.releases, target, 'target');
    rmSync(f.root, { force: true });
    symlinkSync(targetRelease, f.root, 'dir');
    mkdirSync(f.state, { recursive: true });
    writeFileSync(
      join(f.state, 'in-progress'),
      [
        'phase=switched',
        `target=${target}`,
        `previous=${f.previous}`,
        'snapshot=',
        `release=${targetRelease}`,
        `previous_release=${realpathSync(f.previousRelease)}`,
        'local=1',
        '',
      ].join('\n'),
    );

    const result = await f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8')).sha, target);
    assert.equal(
      readFileSync(join(f.state, 'hold'), 'utf8').split('\n')[0],
      `local-deploy ${target}`,
    );
  } finally {
    f.close();
  }
});

test('switched recovery of a local deploy keeps a manual hold', async () => {
  const f = await fixture();
  try {
    const target = integrationLocalTarget(f, 'crashed-local-manual-hold');
    const targetRelease = writeRelease(f.releases, target, 'target');
    rmSync(f.root, { force: true });
    symlinkSync(targetRelease, f.root, 'dir');
    mkdirSync(f.state, { recursive: true });
    writeFileSync(
      join(f.state, 'in-progress'),
      [
        'phase=switched',
        `target=${target}`,
        `previous=${f.previous}`,
        'snapshot=',
        `release=${targetRelease}`,
        `previous_release=${realpathSync(f.previousRelease)}`,
        'local=1',
        '',
      ].join('\n'),
    );
    writeFileSync(join(f.state, 'hold'), 'manual: incident\n');

    const result = await f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.state, 'hold'), 'utf8'), 'manual: incident\n');
    assert.match(result.stdout, /keeping manual hold/);
  } finally {
    f.close();
  }
});

test('insufficient free disk space blocks deployment before snapshot or restart', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'low disk target');
    fakeTool(
      f.bin,
      'df',
      `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/fixture 1048576 1048576 0 100%%\n'`,
    );
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 75, result.stderr + result.stdout);
    assert.match(result.stderr, /insufficient free disk space for the database snapshot/);
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('the watcher deploys the newest green main commit and skips failed commits', async () => {
  const f = await fixture();
  try {
    const broken = pushTarget(f, 'broken');
    mkdirSync(join(f.state, 'failed'), { recursive: true });
    writeFileSync(join(f.state, 'failed', broken), 'health check failed');
    const target = pushTarget(f, 'newest');
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('a failed health check rolls back to the previous release and restores an untouched snapshot', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'broken target');
    writeFileSync(join(f.fake, `broken-${target}`), '');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(realpathSync(f.root), realpathSync(f.previousRelease));
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), f.previous);
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'rolled-back');
    assert.equal(record.failed, target);
    assert.equal(sqlite(f.db, "select count(*) from step where id='written-after'"), '0');
    assert.ok(existsSync(join(f.state, 'failed', target)));
  } finally {
    f.close();
  }
});

test('a failed health check keeps a database that received writes after the snapshot', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'broken target');
    writeFileSync(join(f.fake, `broken-${target}`), '');
    writeFileSync(join(f.fake, `write-on-start-${target}`), '');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(realpathSync(f.root), realpathSync(f.previousRelease));
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'rolled-back-code');
    assert.equal(sqlite(f.db, "select count(*) from step where id='written-after'"), '1');
  } finally {
    f.close();
  }
});

function migrateOnStart(f, target, { accepted = false, backfill = true } = {}) {
  writeFileSync(join(f.fake, `broken-${target}`), '');
  writeFileSync(
    join(f.fake, `migrate-on-start-${target}.sql`),
    `BEGIN;
     ${accepted ? "INSERT INTO step VALUES ('accepted-after', 'build', 'done', NULL, NULL);" : ''}
     ${backfill ? "CREATE TABLE step_quota(stepId TEXT PRIMARY KEY, quotaBlock TEXT); INSERT INTO step_quota VALUES ('sentinel', 'preserved');" : ''}
     ${MARKER_SQL}
     COMMIT;`,
  );
}

function probeLog(f) {
  fakeTool(
    f.bin,
    'sqlite3',
    `if [[ "$*" == *"type = 'trigger'"* ]]; then
  echo probe >> "${f.fake}/probe.log"
  [ ! -f "${f.fake}/probe-fails" ] || exit 1
  [ ! -f "${f.fake}/probe-fail-after" ] || [ "$(wc -l < "${f.fake}/probe.log" | tr -d ' ')" -le "$(cat "${f.fake}/probe-fail-after")" ] || exit 1
fi
exec /usr/bin/sqlite3 "$@"`,
  );
}

async function heldFixture({ accepted = true, ...options } = {}) {
  const f = await fixture(options);
  const target = pushTarget(f, 'side-table target', { [MARKER_FILE]: MARKER_SQL });
  migrateOnStart(f, target, { accepted });
  probeLog(f);
  const result = await f.run(DEPLOY, [target]);
  return { f, target, result };
}

const starts = (f) => f.log('server-starts.log').trim().split('\n').filter(Boolean);
const journal = (f) => readFileSync(join(f.state, 'in-progress'), 'utf8');
const sentinel = (f) => sqlite(f.db, "SELECT quotaBlock FROM step_quota WHERE stepId = 'sentinel'");

test('failed health with fenced step storage does not certify legacy rollback as writable', async () => {
  const { f, target, result } = await heldFixture();
  try {
    assert.equal(sentinel(f), 'preserved');
    assert.equal(sqlite(f.db, "SELECT count(*) FROM step WHERE id = 'accepted-after'"), '1');
    assert.deepEqual(starts(f), [target]);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'repair-required');
    assert.equal(record.failed, target);
    assert.match(journal(f), /^phase=repair-required$/m);
    assert.ok(readlinkSync(f.root).includes(target.slice(0, 12)));
    const fields = Object.fromEntries(
      journal(f)
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    assert.equal(fields.target, target);
    assert.equal(fields.previous, f.previous);
    assert.equal(fields.release, readlinkSync(f.root));
    assert.equal(fields.previous_release, realpathSync(f.previousRelease));
    assert.ok(fields.snapshot.startsWith(f.backups) && existsSync(fields.snapshot));
    assert.ok(fields.reason.length > 0);
    assert.equal(sqlite(f.db, "select status from deploy_lease where id='server'"), 'draining');
    assert.ok(!existsSync(join(f.state, 'failed', target)));
  } finally {
    f.close();
  }
});

test('marked backfill and unknown probe never certify an old writer', async () => {
  const backfill = await heldFixture({ accepted: false });
  try {
    assert.equal(backfill.result.status, 3, backfill.result.stderr + backfill.result.stdout);
    assert.deepEqual(starts(backfill.f), [backfill.target]);
    assert.equal(sentinel(backfill.f), 'preserved');
    assert.match(journal(backfill.f), /^phase=repair-required$/m);
  } finally {
    backfill.f.close();
  }
  const f = await fixture();
  try {
    const target = pushTarget(f, 'unreadable probe');
    writeFileSync(join(f.fake, `broken-${target}`), '');
    probeLog(f);
    writeFileSync(join(f.fake, 'probe-fail-after'), '1');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.deepEqual(starts(f), [target]);
    assert.match(journal(f), /^phase=repair-required$/m);
    assert.ok(readlinkSync(f.root).includes(target.slice(0, 12)));
  } finally {
    f.close();
  }
});

test('marker-aware previous artifacts keep the ordinary comparator rollback', async () => {
  for (const accepted of [false, true]) {
    const f = await fixture();
    try {
      const target = pushTarget(f, 'side-table target', { [MARKER_FILE]: MARKER_SQL });
      writeFileSync(join(f.previousRelease, 'drizzle', '0300_step_marker.sql'), MARKER_SQL);
      migrateOnStart(f, target, { accepted, backfill: false });
      const result = await f.run(DEPLOY, [target]);
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.deepEqual(starts(f), [target, f.previous]);
      const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
      assert.equal(record.result, accepted ? 'rolled-back-code' : 'rolled-back');
      assert.ok(!existsSync(join(f.state, 'in-progress')));
    } finally {
      f.close();
    }
  }
});

test('interrupted restore phase resumes the selected snapshot and repair refuses a missing live DB', async () => {
  for (const phase of ['restoring', 'restored']) {
    const f = await fixture();
    try {
      const target = pushTarget(f, `interrupted-${phase}`);
      const targetRelease = writeRelease(f.releases, target, 'target');
      rmSync(f.root, { force: true });
      symlinkSync(targetRelease, f.root, 'dir');
      mkdirSync(f.backups, { recursive: true });
      mkdirSync(f.state, { recursive: true });
      const snapshot = join(f.backups, `predeploy-${phase}.db`);
      cpSync(f.db, snapshot);
      sqlite(f.db, `CREATE TABLE step_quota(stepId TEXT); ${MARKER_SQL}`);
      if (phase === 'restoring') rmSync(f.db);
      writeFileSync(
        join(f.state, 'in-progress'),
        `phase=${phase}\ntarget=${target}\nprevious=${f.previous}\nsnapshot=${snapshot}\nrelease=${targetRelease}\nprevious_release=${realpathSync(f.previousRelease)}\n`,
      );
      probeLog(f);
      const result = await f.run(DEPLOY, ['--recover']);
      assert.equal(result.status, 1, `${phase}: ${result.stderr}${result.stdout}`);
      assert.equal(f.log('probe.log'), '');
      assert.deepEqual(starts(f), [f.previous]);
      assert.equal(
        sqlite(f.db, `select count(*) from sqlite_master where name = '${MARKER}'`),
        phase === 'restoring' ? '0' : '1',
      );
      assert.ok(!existsSync(join(f.state, 'in-progress')));
    } finally {
      f.close();
    }
  }

  const stuck = await fixture();
  try {
    const target = pushTarget(stuck, 'stuck stop');
    const targetRelease = writeRelease(stuck.releases, target, 'target');
    rmSync(stuck.root, { force: true });
    symlinkSync(targetRelease, stuck.root, 'dir');
    mkdirSync(stuck.state, { recursive: true });
    const snapshot = join(stuck.backups, 'predeploy-stuck.db');
    mkdirSync(stuck.backups, { recursive: true });
    cpSync(stuck.db, snapshot);
    const text = `phase=restoring\ntarget=${target}\nprevious=${stuck.previous}\nsnapshot=${snapshot}\nrelease=${targetRelease}\nprevious_release=${realpathSync(stuck.previousRelease)}\n`;
    writeFileSync(join(stuck.state, 'in-progress'), text);
    const owner = '11111111-1111-4111-8111-111111111111';
    sqlite(
      stuck.db,
      `insert into deploy_lease values ('server', '${owner}', 'draining', 4102444800000)`,
    );
    writeFileSync(join(stuck.state, 'lease-owner'), `${owner}\n`);
    writeFileSync(join(stuck.fake, 'stop-fails'), '');
    const result = await stuck.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.equal(readFileSync(join(stuck.state, 'in-progress'), 'utf8'), text);
    assert.equal(sqlite(stuck.db, "select status from deploy_lease where id='server'"), 'draining');
    assert.doesNotMatch(stuck.log('lease-requests.log'), /DELETE/);
    assert.deepEqual(starts(stuck), []);
  } finally {
    stuck.close();
  }

  const missing = await heldFixture();
  try {
    rmSync(missing.f.db);
    rmSync(`${missing.f.db}-wal`, { force: true });
    rmSync(`${missing.f.db}-shm`, { force: true });
    const result = await missing.f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.match(result.stderr, /live database is missing/);
    assert.ok(!existsSync(missing.f.db));
    assert.deepEqual(starts(missing.f), [missing.target]);
    assert.match(journal(missing.f), /^phase=repair-required$/m);
  } finally {
    missing.f.close();
  }
});

test('watcher rolls forward a held database without waiting for a stale lease', async () => {
  const { f, target } = await heldFixture();
  try {
    sqlite(f.db, "INSERT INTO step VALUES ('stranded', 'build', 'claimed', 'm1', NULL)");
    const probesBefore = f.log('probe.log');
    const puts = f.log('lease-requests.log').match(/PUT/g).length;
    const fix = pushTarget(f, 'compatible fix', { [MARKER_FILE]: MARKER_SQL });
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(starts(f), [target, fix]);
    assert.equal(f.log('lease-requests.log').match(/PUT/g).length, puts);
    assert.match(f.log('lease-requests.log'), /DELETE owner/);
    assert.equal(sqlite(f.db, "select status from deploy_lease where id='server'"), 'accepting');
    assert.equal(sentinel(f), 'preserved');
    assert.equal(sqlite(f.db, "SELECT count(*) FROM step WHERE id = 'accepted-after'"), '1');
    assert.equal(sqlite(f.db, "SELECT count(*) FROM step WHERE id = 'stranded'"), '1');
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), fix);
    assert.ok(!existsSync(join(f.state, 'in-progress')));
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'deployed');
    assert.equal(record.sha, fix);
    assert.equal(
      f.log('probe.log').trim().split('\n').length,
      probesBefore.trim().split('\n').length + 2,
    );
  } finally {
    f.close();
  }
});

test('repair roll-forward clears a stale local deploy hold', async () => {
  const { f } = await heldFixture();
  try {
    const local = integrationLocalTarget(f, 'local build before repair');
    writeFileSync(join(f.state, 'hold'), `local-deploy ${local}\n`);
    const fix = pushTarget(f, 'compatible fix clearing local hold', { [MARKER_FILE]: MARKER_SQL });
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), fix);
    assert.ok(!existsSync(join(f.state, 'hold')));
  } finally {
    f.close();
  }
});

test('held target retries once then waits for a different compatible green build', async () => {
  const { f, target } = await heldFixture();
  try {
    const retry = await f.run(WATCH, []);
    assert.equal(retry.status, 3, retry.stderr + retry.stdout);
    assert.deepEqual(starts(f), [target, target]);
    assert.match(journal(f), /^retried=1$/m);
    assert.match(journal(f), /^phase=repair-required$/m);
    assert.ok(existsSync(join(f.state, 'failed', target)));
    pushTarget(f, 'incompatible', { [MARKER_FILE]: 'select 1;\n' });
    const waiting = await f.run(WATCH, []);
    assert.equal(waiting.status, 0, waiting.stderr + waiting.stdout);
    assert.deepEqual(starts(f), [target, target]);
    assert.equal(sentinel(f), 'preserved');
    assert.match(journal(f), /^phase=repair-required$/m);
    const fix = pushTarget(f, 'compatible', { [MARKER_FILE]: MARKER_SQL });
    const done = await f.run(WATCH, []);
    assert.equal(done.status, 0, done.stderr + done.stdout);
    assert.deepEqual(starts(f), [target, target, fix]);
    assert.ok(!existsSync(join(f.state, 'in-progress')));
  } finally {
    f.close();
  }
});

test('repair holds without probing when a local stop is unconfirmed', async () => {
  const { f, target } = await heldFixture();
  try {
    pushTarget(f, 'compatible', { [MARKER_FILE]: MARKER_SQL });
    const probes = f.log('probe.log');
    writeFileSync(join(f.fake, 'stop-fails'), '');
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.equal(f.log('probe.log'), probes);
    assert.deepEqual(starts(f), [target]);
    assert.match(journal(f), /^phase=repair-required$/m);
    assert.equal(sqlite(f.db, "select status from deploy_lease where id='server'"), 'draining');
  } finally {
    f.close();
  }
});

test('watcher deploys only marker-aware builds over a marked file and does not deploy on a probe error', async () => {
  const f = await fixture();
  try {
    sqlite(f.db, MARKER_SQL);
    const compatible = pushTarget(f, 'compatible', { [MARKER_FILE]: MARKER_SQL });
    pushTarget(f, 'newer incompatible', { [MARKER_FILE]: 'select 1;\n' });
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), compatible);
  } finally {
    f.close();
  }
  const unreadable = await fixture();
  try {
    sqlite(unreadable.db, MARKER_SQL);
    probeLog(unreadable);
    writeFileSync(join(unreadable.fake, 'probe-fails'), '');
    pushTarget(unreadable, 'compatible', { [MARKER_FILE]: MARKER_SQL });
    const newest = pushTarget(unreadable, 'newer incompatible', { [MARKER_FILE]: 'select 1;\n' });
    const result = await unreadable.run(WATCH, []);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /step marker probe failed/);
    assert.equal(
      readFileSync(join(unreadable.root, 'DEPLOYED_SHA'), 'utf8').trim(),
      unreadable.previous,
    );
    assert.equal(serviceLog(unreadable), '');
    const direct = await unreadable.run(DEPLOY, [newest]);
    assert.equal(direct.status, 1, direct.stderr + direct.stdout);
    assert.match(direct.stderr, /step marker .* unreadable/);
    assert.equal(serviceLog(unreadable), '');
    assert.ok(!existsSync(join(unreadable.state, 'failed', newest)));
  } finally {
    unreadable.close();
  }
});

function sealedRelease(f, name, sql) {
  const dir = join(f.dir, name);
  mkdirSync(join(dir, 'drizzle'), { recursive: true });
  if (sql !== null) writeFileSync(join(dir, 'drizzle', '0300_step.sql'), sql);
  return dir;
}

test('marker-aware check accepts only an exact trigger creation outside comments and strings', async () => {
  const f = await fixture();
  try {
    const accepted = [
      MARKER_SQL,
      `CREATE TRIGGER IF NOT EXISTS "${MARKER}"\n  BEFORE UPDATE ON step BEGIN SELECT 1; END;`,
      `select 1;--> statement-breakpoint\ncreate trigger ${MARKER}\nbefore delete on step begin select 1; end;`,
      `/* note */ CREATE TRIGGER \`${MARKER}\` BEFORE INSERT ON step BEGIN SELECT 1; END;`,
    ];
    const rejected = [
      `-- ${MARKER_SQL}`,
      `/* ${MARKER_SQL} */`,
      `select 'CREATE TRIGGER ${MARKER} x';`,
      `CREATE TRIGGER ${MARKER}_v2 BEFORE UPDATE ON step BEGIN SELECT 1; END;`,
      `CREATE TRIGGER other_${MARKER} BEFORE UPDATE ON step BEGIN SELECT 1; END;`,
      `CREATE TEMP TRIGGER ${MARKER} BEFORE UPDATE ON step BEGIN SELECT 1; END;`,
      `DROP TRIGGER ${MARKER};`,
      `CREATE TRIGGER step_require_writer_generation_delete BEFORE DELETE ON step BEGIN SELECT 1; END;`,
      '',
      null,
    ];
    for (const [index, sql] of accepted.entries()) {
      const dir = sealedRelease(f, `accepted-${index}`, sql);
      assert.equal((await f.run(DEPLOY, ['--marker-aware', dir])).status, 0, sql);
    }
    for (const [index, sql] of rejected.entries()) {
      const dir = sealedRelease(f, `rejected-${index}`, sql);
      assert.equal((await f.run(DEPLOY, ['--marker-aware', dir])).status, 1, String(sql));
    }
  } finally {
    f.close();
  }
});

test('repair candidate scan logs a CI evidence API error instead of holding silently', async () => {
  const { f } = await heldFixture();
  try {
    pushTarget(f, 'newer unchecked commit', { [MARKER_FILE]: MARKER_SQL });
    f.evidenceState.set('requireAuthorization', 'Bearer never-sent');
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(
      result.stdout + result.stderr,
      /repair candidate scan stopped: CI evidence unavailable.*GitHub API 403/,
    );
  } finally {
    f.close();
  }
});

test('a staged candidate without an exact trigger creation is not eligible to repair or deploy', async () => {
  const { f, target } = await heldFixture();
  try {
    const fake = pushTarget(f, 'commented marker', {
      [MARKER_FILE]: `-- ${MARKER_SQL}select 1;\n`,
    });
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.deepEqual(starts(f), [target]);
    assert.ok(existsSync(join(f.state, 'failed', fake)));
    assert.match(journal(f), /^phase=repair-required$/m);
  } finally {
    f.close();
  }
  const live = await fixture();
  try {
    sqlite(live.db, MARKER_SQL);
    const comment = pushTarget(live, 'commented marker', {
      [MARKER_FILE]: `-- ${MARKER_SQL}select 1;\n`,
    });
    const result = await live.run(DEPLOY, [comment]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /cannot write the marked step storage/);
    assert.equal(serviceLog(live), '');
    assert.ok(existsSync(join(live.state, 'failed', comment)));
  } finally {
    live.close();
  }
});

test('repair finalization attests the local commit and readable marker', async () => {
  const scenarios = [
    ['stale version commit', (f) => writeFileSync(join(f.fake, 'version-commit'), 'deadbee')],
    [
      'unreadable marker',
      (f) =>
        writeFileSync(
          join(f.fake, 'probe-fail-after'),
          String(f.log('probe.log').trim().split('\n').length + 1),
        ),
    ],
  ];
  for (const [name, arrange] of scenarios) {
    const { f, target } = await heldFixture();
    try {
      arrange(f);
      const fix = pushTarget(f, 'compatible', { [MARKER_FILE]: MARKER_SQL });
      const result = await f.run(WATCH, []);
      assert.equal(result.status, 3, `${name}: ${result.stderr}${result.stdout}`);
      assert.deepEqual(starts(f), [target, fix], name);
      assert.ok(existsSync(join(f.state, 'failed', fix)), name);
      assert.match(journal(f), /^phase=repair-required$/m);
      assert.equal(
        JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8')).result,
        'repair-required',
        name,
      );
      assert.equal(sqlite(f.db, "select status from deploy_lease where id='server'"), 'draining');
      assert.ok(!existsSync(join(f.fake, 'up')), name);
    } finally {
      f.close();
    }
  }
});

test('watcher recovers an interrupted deploy before the same-SHA exit', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f);
    const targetRelease = writeRelease(f.releases, target, 'target');
    rmSync(f.root, { force: true });
    symlinkSync(targetRelease, f.root, 'dir');
    mkdirSync(f.state, { recursive: true });
    writeFileSync(
      join(f.state, 'in-progress'),
      `phase=switched\ntarget=${target}\nprevious=${f.previous}\nsnapshot=\nrelease=${targetRelease}\nprevious_release=${realpathSync(f.previousRelease)}\n`,
    );
    const result = await f.run(WATCH, []);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(starts(f), [target]);
    assert.ok(!existsSync(join(f.state, 'in-progress')));
  } finally {
    f.close();
  }
});

test('switched recovery with an unreachable server stops first and never releases another owner', async () => {
  const setup = async () => {
    const f = await fixture();
    const target = pushTarget(f);
    const targetRelease = writeRelease(f.releases, target, 'target');
    rmSync(f.root, { force: true });
    symlinkSync(targetRelease, f.root, 'dir');
    mkdirSync(f.state, { recursive: true });
    writeFileSync(
      join(f.state, 'in-progress'),
      `phase=switched\ntarget=${target}\nprevious=${f.previous}\nsnapshot=\nrelease=${targetRelease}\nprevious_release=${realpathSync(f.previousRelease)}\n`,
    );
    writeFileSync(join(f.fake, 'lease-dead'), '');
    return { f, target };
  };
  const foreign = await setup();
  try {
    sqlite(
      foreign.f.db,
      "insert into deploy_lease values ('server', 'other-owner', 'draining', 4102444800000)",
    );
    const result = await foreign.f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(serviceLog(foreign.f), /stop[\s\S]*start/);
    assert.deepEqual(starts(foreign.f), [foreign.target]);
    assert.ok(!existsSync(join(foreign.f.state, 'lease-owner')));
    assert.equal(
      sqlite(foreign.f.db, "select owner || ':' || status from deploy_lease where id='server'"),
      'other-owner:draining',
    );
  } finally {
    foreign.f.close();
  }
  const owned = await setup();
  try {
    const owner = '22222222-2222-4222-8222-222222222222';
    sqlite(
      owned.f.db,
      `insert into deploy_lease values ('server', '${owner}', 'draining', 4102444800000)`,
    );
    writeFileSync(join(owned.f.state, 'lease-owner'), `${owner}\n`);
    const result = await owned.f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(
      sqlite(owned.f.db, "select status from deploy_lease where id='server'"),
      'accepting',
    );
  } finally {
    owned.f.close();
  }
  const stuck = await setup();
  try {
    writeFileSync(join(stuck.f.fake, 'stop-fails'), '');
    const before = journal(stuck.f);
    const result = await stuck.f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.equal(journal(stuck.f), before);
    assert.deepEqual(starts(stuck.f), []);
  } finally {
    stuck.f.close();
  }
});

test('an active in-server Coordinator turn makes the attempt busy before any snapshot or restart', async () => {
  const f = await fixture({ claimedCoordinator: 1 });
  try {
    const target = pushTarget(f);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 75, result.stderr + result.stdout);
    assert.match(result.stderr, /Coordinator|computer|busy|starved/);
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('a claimed in-server session turn blocks the restart before any snapshot', async () => {
  const f = await fixture({ claimedSession: 1 });
  try {
    const target = pushTarget(f);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 75, result.stderr + result.stdout);
    assert.match(result.stderr, /claimed step|busy/);
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('server-only deploy does not wait for long-lived steps held by a remote runner', async () => {
  const f = await fixture({ claimedRunner: 1 });
  try {
    sqlite(f.db, "insert into step values ('long-session', 'session', 'claimed', 'm1', null)");
    const target = pushTarget(f);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('open computer calls other than takeover requests block the restart', async () => {
  const f = await fixture({ openComputerCalls: 1 });
  try {
    const target = pushTarget(f);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 75, result.stderr + result.stdout);
    assert.equal(serviceLog(f), '');
  } finally {
    f.close();
  }
});

test('a deploy builds at a lower priority so the live server keeps the machine', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const nice = f.log('nice.log');
    assert.match(nice, /-n 10/);
    assert.match(nice, /npx/);
    assert.match(nice, /build\.mjs|--filter @cairn\/web build/);
  } finally {
    f.close();
  }
});

test('a target whose server build and runner source are unchanged is recorded without a restart', async () => {
  const f = await fixture();
  try {
    const first = pushTarget(f, 'unchanged');
    const fresh = await f.run(DEPLOY, [first]);
    assert.equal(fresh.status, 0, fresh.stderr + fresh.stdout);
    const restarts = serviceLog(f).split('\n').filter(Boolean).length;
    assert.ok(restarts > 0, 'the first deploy restarts the service');

    const second = pushTarget(f, 'unchanged', { 'docs/note-about-the-same-build.md': 'doc\n' });
    const skipped = await f.run(DEPLOY, [second]);
    assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
    assert.equal(serviceLog(f).split('\n').filter(Boolean).length, restarts);
    assert.match(skipped.stdout, /without a restart/);
    assert.match(readFileSync(join(f.data, 'deploy.json'), 'utf8'), new RegExp(second));
  } finally {
    f.close();
  }
});

test('a legacy application directory is preserved and replaced by the release symlink', async () => {
  const f = await fixture();
  try {
    rmSync(f.root, { force: true });
    cpSync(f.previousRelease, f.root, { recursive: true });
    const target = pushTarget(f);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
    assert.ok(readlinkSync(f.root).includes(target.slice(0, 12)));
    assert.ok(existsSync(join(f.state, 'legacy-root', 'tsnet-sidecar-fixture')));
    assert.ok(
      readdirSync(f.releases).some(
        (name) => name.startsWith('legacy-') && existsSync(join(f.releases, name, 'DEPLOYED_SHA')),
      ),
    );
  } finally {
    f.close();
  }
});

test('recovery finishes an interrupted healthy target before any newer deployment', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f);
    const targetRelease = writeRelease(f.releases, target, 'target');
    rmSync(f.root, { force: true });
    symlinkSync(targetRelease, f.root, 'dir');
    mkdirSync(f.state, { recursive: true });
    mkdirSync(f.backups, { recursive: true });
    const snapshot = join(f.backups, 'predeploy-recovery.db');
    cpSync(f.db, snapshot);
    writeFileSync(
      join(f.state, 'in-progress'),
      [
        'phase=switched',
        `target=${target}`,
        `previous=${f.previous}`,
        `snapshot=${snapshot}`,
        `release=${targetRelease}`,
        `previous_release=${realpathSync(f.previousRelease)}`,
        '',
      ].join('\n'),
    );
    const result = await f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.sha, target);
    assert.equal(record.result, 'deployed');
    assert.match(serviceLog(f), /start/);
    assert.ok(!existsSync(join(f.state, 'in-progress')));
  } finally {
    f.close();
  }
});

test('the installer writes a 5-minute systemd timer whose watcher path comes from the home directory, not the env file', async () => {
  const f = await fixture();
  try {
    const envFile = join(f.dir, 'deploy.env');
    writeFileSync(envFile, 'CAIRN_GITHUB_TOKEN=fixture-token\n');
    const missing = await f.run(INSTALL, ['--env-file', envFile, '--no-load'], {
      HOME: join(f.dir, 'no-checkout'),
    });
    assert.equal(missing.status, 2, missing.stderr + missing.stdout);
    assert.match(missing.stderr, /does not contain scripts\/ops\/deploy-watch\.sh/);
    const result = await f.run(INSTALL, ['--env-file', envFile, '--no-load']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const units = join(f.dir, '.config', 'systemd', 'user');
    const service = readFileSync(join(units, 'cairn-self-deploy.service'), 'utf8');
    assert.match(service, new RegExp(`^EnvironmentFile=${envFile}$`, 'm'));
    assert.match(
      service,
      /^ExecStart=\/bin\/bash %h\/deploy-build\/scripts\/ops\/deploy-watch\.sh$/m,
    );
    const timer = readFileSync(join(units, 'cairn-self-deploy.timer'), 'utf8');
    assert.match(timer, /OnBootSec=60s/);
    assert.match(timer, /OnUnitActiveSec=5m/);
    assert.match(timer, /AccuracySec=30s/);
  } finally {
    f.close();
  }
});

test('watcher does not mark a SHA failed on GitHub API outage and reuses cached green evidence offline', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'offline-target');
    const outage = await f.run(WATCH, [], { CAIRN_GITHUB_API_BASE: 'http://127.0.0.1:9' });
    assert.equal(outage.status, 0, outage.stderr + outage.stdout);
    assert.ok(!existsSync(join(f.state, 'failed', target)));
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), f.previous);
    const cacheDir = join(f.state, 'github-evidence');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, `${target}.json`),
      JSON.stringify({ green: true, sha: target, at: new Date().toISOString() }),
    );
    const cached = await f.run(WATCH, [], { CAIRN_GITHUB_API_BASE: 'http://127.0.0.1:9' });
    assert.equal(cached.status, 0, cached.stderr + cached.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('watcher authenticates evidence calls with the host gh login when CAIRN_GITHUB_TOKEN is unset', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'gh-auth-target');
    f.evidenceState.set('requireAuthorization', 'Bearer fixture-gh-login');
    fakeTool(f.bin, 'gh', '[ "$1 $2" != "auth token" ] || echo fixture-gh-login');
    const result = await f.run(WATCH);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
    assert.ok(
      !result.stdout.includes('fixture-gh-login') && !result.stderr.includes('fixture-gh-login'),
    );
  } finally {
    f.close();
  }
});

test('watcher logs why it found no target when the evidence API refuses it, and stops scanning', async () => {
  const f = await fixture();
  try {
    pushTarget(f, 'rate-limited-1');
    pushTarget(f, 'rate-limited-2');
    f.evidenceState.set('requireAuthorization', 'Bearer never-sent');
    const result = await f.run(WATCH);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(
      result.stdout,
      /no deploy target: CI evidence unavailable.*GitHub API 403.*request budget/,
    );
    assert.equal(f.evidenceRequests.filter((line) => line.includes('/runs')).length, 1);
  } finally {
    f.close();
  }
});

test('watcher queries a superseded commit without its own CI run only once and logs the count', async () => {
  const f = await fixture();
  try {
    const first = pushTarget(f, 'batch-1');
    const second = pushTarget(f, 'batch-2');
    const tip = pushTarget(f, 'batch-tip');
    for (const sha of [first, second, tip]) f.evidenceState.set(`ci:${sha}`, []);
    const one = await f.run(WATCH);
    const two = await f.run(WATCH);
    assert.match(two.stdout, /no deploy target: 3 commit\(s\).* not green/);
    for (const sha of [first, second]) {
      assert.equal(f.evidenceRequests.filter((line) => line.includes(`head_sha=${sha}`)).length, 1);
    }
    assert.equal(f.evidenceRequests.filter((line) => line.includes(`head_sha=${tip}`)).length, 2);
    assert.equal(one.status, 0);
  } finally {
    f.close();
  }
});

test('watcher deploys a head whose first CI run failed and was later rerun green', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'rerun-green');
    f.evidenceState.set(`ci:${target}`, [
      {
        head_sha: target,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
      },
    ]);
    const red = await f.run(WATCH);
    assert.match(red.stdout, /no deploy target: 1 commit\(s\).* not green/);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), f.previous);
    f.evidenceState.delete(`ci:${target}`);
    const green = await f.run(WATCH);
    assert.equal(green.status, 0, green.stderr + green.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('watcher rechecks a stale cached red verdict left by an earlier failed run', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'stale-red');
    const cacheDir = join(f.state, 'github-evidence');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, `${target}.json`),
      JSON.stringify({
        green: false,
        final: true,
        reason: 'run completed/failure',
        at: '2026-12-01T21:38:46Z',
        sha: target,
      }),
    );
    const result = await f.run(WATCH);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('build_target runs from apps/server and aborts before snapshot or restart when server build fails', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'bad-server-build', {
      'apps/server/build.mjs': "console.error('broken build'); process.exit(1);\n",
    });
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);
    assert.ok(existsSync(join(f.state, 'failed', target)));
    assert.ok(!existsSync(join(f.state, 'in-progress')));
  } finally {
    f.close();
  }
});

test('snapshots and rolls back a WAL-mode database when snapshot and stopped DB lack shm files', async () => {
  const f = await fixture({ journalMode: 'WAL' });
  try {
    const target = pushTarget(f, 'wal-broken');
    writeFileSync(join(f.fake, `broken-${target}`), '');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(realpathSync(f.root), realpathSync(f.previousRelease));
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'rolled-back');
    assert.equal(record.failed, target);
  } finally {
    f.close();
  }
});

test('pre-switch failure on a legacy real directory restarts it in place without EISDIR', async () => {
  const f = await fixture();
  try {
    rmSync(f.root, { force: true });
    cpSync(f.previousRelease, f.root, { recursive: true });
    const target = pushTarget(f, 'legacy-pre-switch-fail');
    fakeTool(
      f.bin,
      'sqlite3',
      `for a in "$@"; do
  if [[ "$a" == *".backup"* ]]; then exit 1; fi
done
exec /usr/bin/sqlite3 "$@"`,
    );
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.doesNotMatch(result.stderr, /EISDIR/);
    assert.ok(!existsSync(join(f.state, 'in-progress')));
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), f.previous);
  } finally {
    f.close();
  }
});

test('an unhealthy rollback records rollback-unhealthy, preserves DB backups, releases lease, and exits 3', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'double-broken');
    writeFileSync(join(f.fake, `broken-${target}`), '');
    writeFileSync(join(f.fake, `broken-${f.previous}`), '');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.match(result.stderr, /CRITICAL:/);
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'rollback-unhealthy');
    assert.equal(record.failed, target);
    assert.ok(readdirSync(f.backups).some((name) => name.startsWith('predeploy-')));
    assert.ok(readdirSync(f.backups).some((name) => name.startsWith('failed-')));
    assert.equal(sqlite(f.db, "select status from deploy_lease where id='server'"), 'accepting');
  } finally {
    f.close();
  }
});

test('a failed migration rehearsal marks target failed without touching running service or DB', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'bad-migration', {
      'apps/server/src/db/client.ts':
        "export function openDbWithHandle() { throw new Error('migration failed'); }\n",
    });
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);
    assert.ok(existsSync(join(f.state, 'failed', target)));
    assert.ok(!existsSync(join(f.state, 'in-progress')));
  } finally {
    f.close();
  }
});

test('recovery clears an interrupted building phase without stopping the running server', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f);
    mkdirSync(f.state, { recursive: true });
    writeFileSync(
      join(f.state, 'in-progress'),
      `phase=building\ntarget=${target}\nprevious=${f.previous}\nsnapshot=\nrelease=\nprevious_release=${realpathSync(f.previousRelease)}\n`,
    );
    const result = await f.run(DEPLOY, ['--recover']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(serviceLog(f), '');
    assert.ok(!existsSync(join(f.state, 'in-progress')));
  } finally {
    f.close();
  }
});

test('recovery rolls back interrupted switching, unhealthy switched, and restoring phases', async () => {
  for (const phase of ['switching', 'switched', 'restoring']) {
    const f = await fixture();
    try {
      const target = pushTarget(f, `interrupted-${phase}`);
      const targetRelease = writeRelease(f.releases, target, 'target');
      writeFileSync(join(f.fake, `broken-${target}`), '');
      rmSync(f.root, { force: true });
      symlinkSync(targetRelease, f.root, 'dir');
      mkdirSync(f.state, { recursive: true });
      mkdirSync(f.backups, { recursive: true });
      const snapshot = join(f.backups, `predeploy-${phase}.db`);
      cpSync(f.db, snapshot);
      writeFileSync(
        join(f.state, 'in-progress'),
        [
          `phase=${phase}`,
          `target=${target}`,
          `previous=${f.previous}`,
          `snapshot=${snapshot}`,
          `release=${targetRelease}`,
          `previous_release=${realpathSync(f.previousRelease)}`,
          '',
        ].join('\n'),
      );
      const result = await f.run(DEPLOY, ['--recover']);
      assert.equal(result.status, 1, `${phase}: ${result.stderr}${result.stdout}`);
      assert.equal(realpathSync(f.root), realpathSync(f.previousRelease));
      const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
      assert.equal(record.result, 'rolled-back');
      assert.ok(!existsSync(join(f.state, 'in-progress')));
    } finally {
      f.close();
    }
  }
});

test('refuses before snapshot or restart when server lacks /api/server/deploy/lease (404)', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f);
    fakeTool(
      f.bin,
      'curl',
      `url="\${@: -1}"
if [[ "$url" == */api/server/deploy/lease ]]; then printf 404; exit 0; fi
printf 200`,
    );
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /deployment lease endpoint/);
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);
  } finally {
    f.close();
  }
});

test('failed or older target deployment restores build checkout to origin/main for subsequent watcher ticks', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'bad-target-checkout', {
      'apps/server/build.mjs': 'process.exit(1);\n',
    });
    const newer = pushTarget(f, 'newer-good');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), newer);
  } finally {
    f.close();
  }
});

test('after a busy attempt, claims stay open until the work that held it finishes', async () => {
  const f = await fixture({ claimedCoordinator: 1 });
  try {
    const target = pushTarget(f, 'long-step');
    const first = await f.run(DEPLOY, [target]);
    assert.equal(first.status, 75, first.stderr + first.stdout);
    const pausesAfterFirst = f.log('lease-requests.log').match(/PUT/g).length;
    const buildsAfterFirst = f.log('npx.log');

    const second = await f.run(DEPLOY, [target]);
    assert.equal(second.status, 75, second.stderr + second.stdout);
    assert.match(second.stderr, /waiting for the work that held the last attempt/);
    assert.equal(f.log('lease-requests.log').match(/PUT/g).length, pausesAfterFirst);
    assert.equal(f.log('npx.log'), buildsAfterFirst);

    sqlite(f.db, "update step set status='done' where id='c0'");
    sqlite(f.db, "insert into step values ('c1', 'chief', 'claimed', null, null)");
    const third = await f.run(DEPLOY, [target]);
    assert.equal(third.status, 75, third.stderr + third.stdout);
    assert.equal(f.log('lease-requests.log').match(/PUT/g).length, pausesAfterFirst + 1);
  } finally {
    f.close();
  }
});

test('check_out_target fetches tags so build.mjs sees the latest desktop-v tag', async () => {
  const f = await fixture();
  try {
    const tagged = pushTarget(f, 'tagged-release', {
      'apps/server/build.mjs': `import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const desc = execFileSync('git', ['describe', '--tags', '--match', 'desktop-v*'], { encoding: 'utf8' }).trim();
if (!desc.startsWith('desktop-v0.1.999')) throw new Error('missing desktop tag: ' + desc);
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.mjs', desc + ':' + readFileSync('../../marker.txt', 'utf8'));
writeFileSync('dist/index.mjs.map', '{}');
writeFileSync(
  'dist/rehearse-migrations.mjs',
  "import { openDbWithHandle } from '../src/db/client.ts';\\nopenDbWithHandle(process.argv[2]).close();\\n",
);
writeFileSync('dist/photon_rs_bg.wasm', 'wasm');
const config = { external: ['better-sqlite3'] };
void config;
`,
    });
    git(f.work, 'tag', 'desktop-v0.1.999');
    git(f.work, 'push', '-q', 'origin', 'tag', 'desktop-v0.1.999');
    const result = await f.run(DEPLOY, [tagged]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(readFileSync(join(f.root, 'dist', 'index.mjs'), 'utf8'), /^desktop-v0\.1\.999/);
  } finally {
    f.close();
  }
});

function buildPrebuiltArchive(dir, sha, { deployedSha = sha, digestOverride = null } = {}) {
  const stage = join(dir, `prebuilt-stage-${sha.slice(0, 8)}-${Date.now()}`);
  mkdirSync(join(stage, 'dist'), { recursive: true });
  mkdirSync(join(stage, 'web'), { recursive: true });
  mkdirSync(join(stage, 'drizzle', 'meta'), { recursive: true });
  mkdirSync(join(stage, 'node_modules', 'better-sqlite3'), { recursive: true });
  writeFileSync(join(stage, 'dist', 'index.mjs'), `prebuilt:${sha}\n`);
  writeFileSync(
    join(stage, 'dist', 'rehearse-migrations.mjs'),
    `import { execFileSync } from 'node:child_process';
const db = process.argv[2];
if (!db) process.exit(2);
execFileSync('sqlite3', [db, "insert into __drizzle_migrations(hash) values ('rehearsed-prebuilt')"]);
`,
  );
  writeFileSync(join(stage, 'dist', 'photon_rs_bg.wasm'), 'wasm');
  writeFileSync(join(stage, 'web', 'index.html'), `<html>prebuilt:${sha}</html>`);
  writeFileSync(join(stage, 'drizzle', 'meta', '_journal.json'), '{"entries":[]}');
  writeFileSync(join(stage, 'node_modules', 'better-sqlite3', 'package.json'), '{}');
  writeFileSync(join(stage, 'DEPLOYED_SHA'), `${deployedSha}\n`);
  const nodeMajor = process.versions.node.split('.')[0];
  const assetName = `cairn-server-${sha.slice(0, 12)}-${process.platform}-${process.arch}-node${nodeMajor}.tar.gz`;
  const archivePath = join(dir, assetName);
  execFileSync('tar', ['-czf', archivePath, '-C', stage, '.'], { env: { PATH: SYSTEM_PATH } });
  const archiveBytes = readFileSync(archivePath);
  const digest = digestOverride ?? createHash('sha256').update(archiveBytes).digest('hex');
  return {
    assetName,
    archiveBytes,
    sha256Text: `${digest}  ${assetName}\n`,
  };
}

test('prebuilt server artifact skips local install and build after checksum verification and migration rehearsal', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'prebuilt-ok');
    const pkg = buildPrebuiltArchive(f.dir, target);
    f.evidenceState.set(`prebuilt:${pkg.assetName}`, pkg.archiveBytes);
    f.evidenceState.set(`prebuilt:${pkg.assetName}.sha256`, pkg.sha256Text);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
    assert.equal(
      readFileSync(join(f.root, 'dist', 'index.mjs'), 'utf8').trim(),
      `prebuilt:${target}`,
    );
    assert.equal(f.log('npx.log'), '');
  } finally {
    f.close();
  }
});

test('corrupted prebuilt sha256 or mismatched DEPLOYED_SHA falls back cleanly to local build', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'prebuilt-bad-sha256');
    const badDigest = buildPrebuiltArchive(f.dir, target, { digestOverride: '0'.repeat(64) });
    f.evidenceState.set(`prebuilt:${badDigest.assetName}`, badDigest.archiveBytes);
    f.evidenceState.set(`prebuilt:${badDigest.assetName}.sha256`, badDigest.sha256Text);
    const first = await f.run(DEPLOY, [target]);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    assert.match(first.stdout + first.stderr, /falling back to local build/);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
    assert.match(
      readFileSync(join(f.root, 'dist', 'index.mjs'), 'utf8'),
      /^artifact:prebuilt-bad-sha256/,
    );
    assert.match(f.log('npx.log'), /--filter @cairn\/web build/);

    const secondTarget = pushTarget(f, 'prebuilt-wrong-deployed-sha');
    const wrongSha = buildPrebuiltArchive(f.dir, secondTarget, { deployedSha: f.previous });
    f.evidenceState.set(`prebuilt:${wrongSha.assetName}`, wrongSha.archiveBytes);
    f.evidenceState.set(`prebuilt:${wrongSha.assetName}.sha256`, wrongSha.sha256Text);
    const second = await f.run(DEPLOY, [secondTarget]);
    assert.equal(second.status, 0, second.stderr + second.stdout);
    assert.match(second.stdout + second.stderr, /falling back to local build/);
    assert.match(
      readFileSync(join(f.root, 'dist', 'index.mjs'), 'utf8'),
      /^artifact:prebuilt-wrong-deployed-sha/,
    );
  } finally {
    f.close();
  }
});

function createConversationTables(db) {
  sqlite(
    db,
    `create table if not exists chief_thread(id text primary key, lastTurnAt integer, activeRun text, archivedAt integer);
     create table if not exists chief_message(id text primary key, threadId text not null, createdAt integer not null);
     create table if not exists coordinator_input(id text primary key, threadId text not null, state text not null);`,
  );
}

test('deploy-watch skips a deploy within 15 minutes of the last one without touching deploy_lease', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'throttled-interval');
    const lastDeployAt = (ageMs) =>
      writeFileSync(
        join(f.state, 'deployed.json'),
        JSON.stringify({
          sha: f.previous,
          previous: f.previous,
          result: 'deployed',
          failed: '',
          snapshot: '',
          at: new Date(Date.now() - ageMs).toISOString(),
          host: 'fixture-host',
        }),
      );

    lastDeployAt(800_000);
    const skipped = await f.run(WATCH);
    assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
    assert.match(skipped.stdout, /min-interval \(\d+s < 900s\)/);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), f.previous);
    assert.equal(f.log('lease-requests.log'), '');
    assert.equal(serviceLog(f), '');

    lastDeployAt(950_000);
    const deployed = await f.run(WATCH);
    assert.equal(deployed.status, 0, deployed.stderr + deployed.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('deploy-watch names each open step and computer call it skips the deploy for', async () => {
  const f = await fixture({ claimedCoordinator: 1, openComputerCalls: 1 });
  try {
    pushTarget(f, 'blocked-by-open-work');
    const skipped = await f.run(WATCH);
    assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
    assert.match(
      skipped.stdout,
      /skipping auto deploy while active work is running \(active=2\): step:c0; call:cc0 click running/,
    );
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), f.previous);
    assert.equal(serviceLog(f), '');
  } finally {
    f.close();
  }
});

test('deploy-watch deploys while the owner is still chatting with the Coordinator', async () => {
  const f = await fixture();
  try {
    createConversationTables(f.db);
    const now = Date.now();
    sqlite(
      f.db,
      `insert into chief_thread values ('t-live', ${now - 5_000}, null, null);
       insert into chief_message values ('m-live', 't-live', ${now - 5_000});`,
    );
    const target = pushTarget(f, 'owner-chatting');
    const deployed = await f.run(WATCH);
    assert.equal(deployed.status, 0, deployed.stderr + deployed.stdout);
    assert.doesNotMatch(deployed.stdout, /quiet buffer/);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('deploy-watch --now and $STATE/deploy-now bypass the interval gate immediately', async () => {
  const f = await fixture();
  try {
    createConversationTables(f.db);
    const now = Date.now();
    mkdirSync(f.state, { recursive: true });
    writeFileSync(
      join(f.state, 'deployed.json'),
      JSON.stringify({
        sha: f.previous,
        previous: f.previous,
        result: 'deployed',
        failed: '',
        snapshot: '',
        at: new Date(now - 30_000).toISOString(),
        host: 'fixture-host',
      }),
    );
    sqlite(
      f.db,
      `insert into chief_thread values ('t-live', ${now - 10_000}, null, null);
       insert into chief_message values ('m-live', 't-live', ${now - 10_000});`,
    );

    const firstTarget = pushTarget(f, 'now-flag');
    const byFlag = await f.run(WATCH, ['--now']);
    assert.equal(byFlag.status, 0, byFlag.stderr + byFlag.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), firstTarget);

    const secondTarget = pushTarget(f, 'now-marker-file');
    writeFileSync(join(f.state, 'deploy-now'), '1\n');
    const byFile = await f.run(WATCH);
    assert.equal(byFile.status, 0, byFile.stderr + byFile.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), secondTarget);
    assert.ok(!existsSync(join(f.state, 'deploy-now')));
  } finally {
    f.close();
  }
});

test('deploy-self waits on active chief_thread.activeRun and pending coordinator_input in active_work_count', async () => {
  const f = await fixture();
  try {
    createConversationTables(f.db);
    const target = pushTarget(f, 'active-coordinator-work');
    sqlite(f.db, `insert into chief_thread values ('t-running', 1000, '{"stepId":"s1"}', null);`);
    const blockedByRun = await f.run(DEPLOY, [target]);
    assert.equal(blockedByRun.status, 75, blockedByRun.stderr + blockedByRun.stdout);
    assert.equal(serviceLog(f), '');
    assert.equal(readdirSync(f.backups).length, 0);

    sqlite(
      f.db,
      `update chief_thread set activeRun=null where id='t-running';
       insert into coordinator_input values ('inp-1', 't-running', 'pending');`,
    );
    rmSync(join(f.state, 'busy-blockers'), { force: true });
    const blockedByInput = await f.run(DEPLOY, [target]);
    assert.equal(blockedByInput.status, 75, blockedByInput.stderr + blockedByInput.stdout);
    assert.equal(serviceLog(f), '');

    sqlite(f.db, `update coordinator_input set state='consumed' where id='inp-1';`);
    rmSync(join(f.state, 'busy-blockers'), { force: true });
    const cleared = await f.run(DEPLOY, [target]);
    assert.equal(cleared.status, 0, cleared.stderr + cleared.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('github-ci-evidence falls back to unfiltered workflow runs when filtered query lags, filters strictly, and picks max id', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'lagging-index-target');
    const unrelatedSha = 'f'.repeat(40);
    f.evidenceState.set(`ci:${target}`, []);
    f.evidenceState.set(
      'ci-unfiltered:1',
      Array.from({ length: 100 }, (_, i) => ({
        id: 1000 + i,
        head_sha: unrelatedSha,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      })),
    );
    f.evidenceState.set('ci-unfiltered:2', [
      {
        id: 5000,
        head_sha: target,
        head_branch: 'main',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
      },
      {
        id: 5001,
        head_sha: target,
        head_branch: 'preflight/other',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      },
      {
        id: 5002,
        head_sha: unrelatedSha,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      },
      {
        id: 4100,
        head_sha: target,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
      },
      {
        id: 4200,
        head_sha: target,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      },
    ]);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
    assert.ok(f.evidenceRequests.some((line) => line.includes(`head_sha=${target}`)));
    assert.ok(
      f.evidenceRequests.some(
        (line) =>
          line.includes('/actions/workflows/ci.yml/runs?') &&
          !line.includes('head_sha=') &&
          line.includes('page=2'),
      ),
    );
  } finally {
    f.close();
  }
});

test('github-ci-evidence unfiltered fallback rejects runs whose event, branch, or sha do not match', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'unfiltered-strict-reject');
    f.evidenceState.set(`ci:${target}`, []);
    f.evidenceState.set('ci-unfiltered:1', [
      {
        id: 9001,
        head_sha: target,
        head_branch: 'main',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
      },
      {
        id: 9002,
        head_sha: target,
        head_branch: 'feature',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      },
      {
        id: 9003,
        head_sha: ZERO,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      },
    ]);
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /no push run of its own/);
    assert.equal(serviceLog(f), '');
  } finally {
    f.close();
  }
});

test('watcher rechecks a stale cached NO_RUN_REASON verdict after RED_RECHECK_MS instead of sticking forever', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'stale-no-run');
    const cacheDir = join(f.state, 'github-evidence');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, `${target}.json`),
      JSON.stringify({
        green: false,
        reason: 'no push run of its own',
        at: new Date(Date.now() - 10 * 60_000).toISOString(),
        sha: target,
      }),
    );
    const result = await f.run(WATCH);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

const HOST = execFileSync('hostname', ['-s'], {
  encoding: 'utf8',
  env: { PATH: SYSTEM_PATH },
}).trim();
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
const ghIssueWrites = (f) =>
  f
    .log('gh.log')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(([group, action]) => group === 'issue' && action !== 'list');

test('the watcher opens a deploy-lag issue with no setting once production trails main by more than two hours', async () => {
  const recent = await fixture();
  try {
    pushTarget(recent, 'landed an hour ago', {}, hoursAgo(1));
    writeFileSync(join(recent.state, 'hold'), 'owner hold\n');
    const result = await recent.run(WATCH);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(ghIssueWrites(recent), []);
  } finally {
    recent.close();
  }
  const f = await fixture();
  try {
    const head = pushTarget(f, 'landed three hours ago', {}, hoursAgo(3));
    writeFileSync(join(f.state, 'hold'), 'owner hold\n');
    const result = await f.run(WATCH);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const writes = ghIssueWrites(f);
    assert.equal(writes.length, 1, JSON.stringify(writes));
    const [created] = writes;
    assert.deepEqual(created.slice(0, 6), [
      'issue',
      'create',
      '-R',
      'xiechimon/cairn',
      '-t',
      `deploy lag: ${HOST} is behind main`,
    ]);
    assert.ok(created[7].startsWith(`${HOST} runs \`${f.previous}\`; origin/main is \`${head}\``));
    assert.match(created[7], /Reason: a deploy hold is set: owner hold/);
    assert.ok(existsSync(join(f.state, 'alarms', head)));
  } finally {
    f.close();
  }
});

test('an open deploy-lag issue gets one comment per new main head, never a second issue, and closes once production catches up', async () => {
  const f = await fixture();
  try {
    pushTarget(f, 'landed three hours ago', {}, hoursAgo(3));
    writeFileSync(join(f.state, 'hold'), 'owner hold\n');
    const tick = async () => {
      const result = await f.run(WATCH);
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    await tick();
    await tick();
    const newer = pushTarget(f, 'landed later');
    await tick();
    await tick();
    writeFileSync(join(f.root, 'DEPLOYED_SHA'), `${newer}\n`);
    await tick();
    assert.deepEqual(
      ghIssueWrites(f).map(([, action, number]) =>
        action === 'create' ? action : `${action} ${number}`,
      ),
      ['create', 'comment 41', 'close 41'],
    );
  } finally {
    f.close();
  }
});
