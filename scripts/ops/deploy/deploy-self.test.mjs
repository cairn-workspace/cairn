import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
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
import test, { after } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';

const fixtureDbTemplates = new Map();
let fixtureDbTemplateDir = null;

after(() => {
  if (fixtureDbTemplateDir !== null) {
    releaseTestTempDir(fixtureDbTemplateDir);
    fixtureDbTemplateDir = null;
    fixtureDbTemplates.clear();
  }
});

const DEPLOY = join(import.meta.dirname, 'deploy-self.sh');
const WATCH = join(import.meta.dirname, 'deploy-watch.sh');
const INSTALL = join(import.meta.dirname, 'install-host-units.sh');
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

function createFixtureDbTemplate(templatePath, journalMode) {
  const drizzleDir = join(import.meta.dirname, '../../..', 'apps', 'server', 'drizzle');
  const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta', '_journal.json'), 'utf8'));
  const chunks = [`pragma journal_mode=${journalMode};`];
  for (const entry of journal.entries) {
    const sqlPath = join(drizzleDir, `${entry.tag}.sql`);
    const raw = readFileSync(sqlPath, 'utf8');
    chunks.push(raw.replaceAll('--> statement-breakpoint', '\n'));
  }
  // Ensure __drizzle_migrations exists so rehearsal logic that counts it is satisfied.
  chunks.push(
    "CREATE TABLE IF NOT EXISTS __drizzle_migrations (id INTEGER PRIMARY KEY, hash text, created_at numeric); INSERT INTO __drizzle_migrations(hash) VALUES ('fixture');",
  );
  if (journalMode.toUpperCase() === 'WAL') {
    chunks.push('PRAGMA wal_checkpoint(TRUNCATE);');
  }
  execFileSync('sqlite3', [templatePath], {
    input: chunks.join('\n'),
    env: { PATH: SYSTEM_PATH },
  });
}

function buildFixtureDb(dbPath, { journalMode = 'WAL' } = {}) {
  let templatePath = fixtureDbTemplates.get(journalMode);
  if (templatePath === undefined) {
    fixtureDbTemplateDir ??= makeTestTempDir('deploy-self-db-template-');
    templatePath = join(fixtureDbTemplateDir, `template-${journalMode.toLowerCase()}.db`);
    createFixtureDbTemplate(templatePath, journalMode);
    fixtureDbTemplates.set(journalMode, templatePath);
  }
  copyFileSync(templatePath, dbPath);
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
  mkdirSync(join(work, 'scripts/ops/deploy'), { recursive: true });
  mkdirSync(join(work, 'packages/shared/src/records'), { recursive: true });
  writeFileSync(join(work, 'scripts/ops/deploy/deploy-watch.sh'), '#!/usr/bin/env bash\nexit 0\n');
  writeFileSync(join(work, 'apps/server/drizzle/meta/_journal.json'), '{"entries":[]}');
  writeFileSync(
    join(work, 'packages/shared/src/records/machine-capabilities.ts'),
    'export const RUNNER_PROTOCOL_VERSION = 5;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 5;\n',
  );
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
const _MARKER_SQL = `CREATE TRIGGER ${MARKER} BEFORE UPDATE ON step\nBEGIN SELECT cairn_step_write_generation(); END;\n`;
const _MARKER_FILE = 'apps/server/drizzle/0300_step_marker.sql';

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
  claimedRunner: _claimedRunner = 0,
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
  mkdirSync(join(checkout, 'scripts', 'ops', 'deploy'), { recursive: true });
  writeFileSync(join(checkout, 'scripts', 'ops', 'deploy', 'install-host-units.sh'), 'exit 0\n');

  const previousRelease = writeRelease(releases, previous, 'previous');
  symlinkSync(previousRelease, root, 'dir');

  const db = join(data, 'server.db');
  buildFixtureDb(db, { journalMode });
  // Seed a team + machine row (real schema). Capabilities/protocol can be overridden per test.
  sqlite(db, `insert or ignore into team (id, name, createdAt) values ('team-test', 'test', 0)`);
  sqlite(db, `insert or ignore into user (id, displayName) values ('user-test', 'u')`);
  sqlite(
    db,
    `insert into machine (id, teamId, name, online, lastSeenAt, capabilities, kind)
     values ('m1', 'team-test', 'fixture', 0, 0, '{"runnerProtocolVersion":5}', 'remote')`,
  );
  // Simulate active work using real tables (step table dropped by migration 0310).
  // claimedCoordinator -> active chief_thread run (counted by drain).
  // claimedSession -> pending coordinator_input (counted by drain).
  // claimedRunner -> legacy arg kept for fixture compat; no step table exists, so no-op.
  // openComputerCalls -> running computer_call (counted by drain).
  if (claimedCoordinator > 0 || claimedSession > 0) {
    sqlite(
      db,
      `insert or ignore into project (id, teamId, name) values ('p-test', 'team-test', 'p')`,
    );
    sqlite(
      db,
      `insert or ignore into chief (id, userId, teamId, createdAt) values ('chief-test', 'user-test', 'team-test', 0)`,
    );
  }
  const now = Date.now();
  for (let i = 0; i < claimedCoordinator; i++) {
    sqlite(
      db,
      `insert into chief_thread (id, chiefId, userId, teamId, title, createdAt, updatedAt, sessionRuntime, sessionId, sessionOpenedAt, activeRun, projectId)
       values ('t${i}', 'chief-test', 'user-test', 'team-test', 't${i}', ${now}, ${now}, 'pi', 'sess-${i}', ${now}, '{"id":"r${i}"}', 'p-test')`,
    );
  }
  for (let i = 0; i < claimedSession; i++) {
    sqlite(
      db,
      `insert into chief_thread (id, chiefId, userId, teamId, title, createdAt, updatedAt, sessionRuntime, sessionId, sessionOpenedAt, projectId)
       values ('ts${i}', 'chief-test', 'user-test', 'team-test', 'ts${i}', ${now}, ${now}, 'pi', 'sess-s${i}', ${now}, 'p-test')`,
    );
    sqlite(
      db,
      `insert into coordinator_input (id, threadId, stepId, kind, ownerMessageIds, content, state, createdAt)
       values ('ci${i}', 'ts${i}', 'step-${i}', 'follow_up', '[]', 'm', 'pending', ${now})`,
    );
  }
  for (let i = 0; i < openComputerCalls; i++)
    sqlite(
      db,
      `insert into computer_call (id, teamId, stepId, toolCallId, machineId, tool, replaySafe, params, state, deadlineAt, createdAt)
       values ('cc${i}', 'team-test', 'step-cc${i}', 'tc${i}', 'm1', 'click', 0, '{}', 'running', ${now + 60000}, ${now})`,
    );
  // claimedRunner: no-op (step table removed; original did not block drain).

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
  if [ -f "${fake}/booting" ]; then
    count=0
    [ -f "${fake}/booting-probes" ] && count=$(cat "${fake}/booting-probes")
    count=$((count + 1))
    echo "$count" > "${fake}/booting-probes"
    limit=999999
    [ -f "${fake}/booting-until-probe" ] && limit=$(cat "${fake}/booting-until-probe")
    if [ "$count" -gt "$limit" ]; then
      rm -f "${fake}/booting"
    else
      case "$url" in */api/user/me) printf 503 ;; *) printf 404 ;; esac
      exit 0
    fi
  fi
  case "$url" in */api/user/me) printf 401 ;; *) printf 404 ;; esac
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
  [ ! -f "${fake}/write-on-start-$sha" ] || sqlite3 "${db}" "insert into computer_call (id, teamId, stepId, toolCallId, machineId, tool, replaySafe, params, state, deadlineAt, createdAt) values ('written-after', 'team-test', 'step-wa', 'tc-wa', 'm1', 'click', 0, '{}', 'succeeded', 60000, 0)"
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
                    head_branch: 'gh-readonly-queue/main/pr-1-abc',
                    event: 'merge_group',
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

function localStageTarget(f, message = 'local target', files = {}) {
  if (git(f.work, 'branch', '--list', 'local-stage') === 'local-stage') {
    git(f.work, 'checkout', '-q', 'local-stage');
  } else {
    git(f.work, 'checkout', '-q', '-b', 'local-stage');
  }
  const sha = commit(f.work, message, files);
  git(f.work, 'checkout', '-q', 'main');
  return sha;
}

function runLocal(f, args, extra = {}) {
  return f.run(DEPLOY, args, {
    CAIRN_DEPLOY_LOCAL_REPO: f.work,
    CAIRN_DEPLOY_LOCAL_BRANCH: 'local-stage',
    ...extra,
  });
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

test('admits only exact main merge-queue CI success with every required check green', async () => {
  for (const run of [
    null,
    { status: 'in_progress', conclusion: null },
    { conclusion: 'failure' },
    { event: 'pull_request' },
    { event: 'push', head_branch: 'main' },
    { head_branch: 'feature' },
    { head_sha: ZERO },
  ]) {
    const f = await fixture();
    try {
      const target = pushTarget(f);
      const success = {
        head_sha: target,
        head_branch: 'gh-readonly-queue/main/pr-1-abc',
        event: 'merge_group',
        status: 'completed',
        conclusion: 'success',
      };
      f.evidenceState.set(`ci:${target}`, run === null ? [] : [{ ...success, ...run }]);
      const result = await f.run(DEPLOY, [target]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /main merge-queue CI is not successful/);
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
    const target = localStageTarget(f, 'missing-token-local');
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

test('local mode deploys a local branch commit without CI evidence or a prebuilt fetch', async () => {
  const f = await fixture();
  try {
    const target = localStageTarget(f, 'local-target');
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

test('local mode refuses commits outside local branch before touching the service', async () => {
  const f = await fixture();
  try {
    localStageTarget(f, 'local-base');
    git(f.work, 'checkout', '-q', '-b', 'side');
    const side = commit(f.work, 'side-only');
    const sideResult = await runLocal(f, ['--local', side]);
    assert.equal(sideResult.status, 2, sideResult.stderr + sideResult.stdout);
    assert.match(sideResult.stderr, /not on local-stage/);

    git(f.work, 'checkout', '-q', 'main');
    const mainOnly = pushTarget(f, 'main-only');
    const mainResult = await runLocal(f, ['--local', mainOnly]);
    assert.equal(mainResult.status, 2, mainResult.stderr + mainResult.stdout);
    assert.match(mainResult.stderr, /not on local-stage/);
    assert.equal(serviceLog(f), '');
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('local mode writes its hold on the without-a-restart path', async () => {
  const f = await fixture();
  try {
    const first = localStageTarget(f, 'unchanged-local');
    const fresh = await runLocal(f, ['--local', first]);
    assert.equal(fresh.status, 0, fresh.stderr + fresh.stdout);
    const restarts = serviceLog(f).split('\n').filter(Boolean).length;
    assert.ok(restarts > 0, 'the first local deploy restarts the service');

    const second = localStageTarget(f, 'unchanged-local', {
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
    const local = localStageTarget(f, 'watched-local');
    const deployed = await runLocal(f, ['--local', local]);
    assert.equal(deployed.status, 0, deployed.stderr + deployed.stdout);
    pushTarget(f, 'newer-main');

    const held = await f.run(WATCH);
    assert.equal(held.status, 0, held.stderr + held.stdout);
    assert.ok(held.stdout.includes(`holding: local-deploy ${local}`), held.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), local);

    sqlite(
      f.db,
      `insert into computer_call (id, teamId, stepId, toolCallId, machineId, tool, replaySafe, params, state, deadlineAt, createdAt)
       values ('active-after-hold', 'team-test', 'step-ah', 'tc-ah', 'm1', 'click', 0, '{}', 'running', ${Date.now() + 60000}, ${Date.now()})`,
    );
    git(f.work, 'merge', '-q', '-s', 'ours', '--no-ff', '-m', 'merge local', 'local-stage');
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
    localStageTarget(f, 'integration-base');
    const outside = pushTarget(f, 'main-only-active');
    const result = await runLocal(f, ['--local', outside]);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /not on local-stage/);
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
    const target = localStageTarget(f, 'blocked-local');
    const result = await runLocal(f, ['--local', target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(
      result.stdout,
      /skipping auto deploy while active work is running \(active=1\): thread:t0/,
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
    const first = localStageTarget(f, 'interval-first');
    const second = localStageTarget(f, 'interval-second');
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
    const interrupted = localStageTarget(f, 'interrupted-local-build');
    const requested = localStageTarget(f, 'requested-local-build');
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
    const target = localStageTarget(f, 'crashed-local-switched');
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
    const target = localStageTarget(f, 'crashed-local-manual-hold');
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
    assert.equal(sqlite(f.db, "select count(*) from computer_call where id='written-after'"), '0');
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
    assert.equal(sqlite(f.db, "select count(*) from computer_call where id='written-after'"), '1');
  } finally {
    f.close();
  }
});

test('drain uses real migrated tables and refuses when a queried drain table is missing (s27)', async () => {
  const f = await fixture();
  try {
    // The fixture DB is built from apps/server/drizzle/*.sql in _journal.json order.
    // The step table was dropped by migration 0310, so drain must not query it.
    // A normal precheck should succeed (no "no such table" from step).
    const pre = await f.run(DEPLOY, ['--precheck']);
    assert.equal(pre.status, 0, pre.stderr + pre.stdout);
    assert.doesNotMatch(pre.stderr + pre.stdout, /no such table/i);

    // With computer_call dropped, deploy must refuse (not silently proceed).
    sqlite(f.db, 'drop table computer_call');
    const target = pushTarget(f, 'target-missing-computer-call');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr + result.stdout, /computer_call|refused/i);
    assert.equal(serviceLog(f), '');
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('health check waits while server reports booting progress (s27)', async () => {
  const f = await fixture();
  try {
    // The server reports booting (503) past the normal health window, then becomes healthy.
    // HEALTH_TRIES=60, HEALTH_INTERVAL=2 => 120s window. "10s after" => 5 more iterations.
    writeFileSync(join(f.fake, 'booting'), '');
    writeFileSync(join(f.fake, 'booting-until-probe'), '70');
    const target = pushTarget(f, 'slow-boot-target');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'deployed');
    assert.equal(record.sha, target);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('systemd unit TimeoutStopSec covers SHUTDOWN_TURN_DRAIN_MS (s27)', async () => {
  const unitPath = join(import.meta.dirname, '../../../infra/systemd/cairn-server.service');
  assert.ok(existsSync(unitPath), 'infra/systemd/cairn-server.service must exist');
  const unit = readFileSync(unitPath, 'utf8');
  const m = unit.match(/^\s*TimeoutStopSec\s*=\s*(\d+)\s*$/m);
  assert.ok(m, 'TimeoutStopSec must be set');
  const timeoutSec = Number(m[1]);
  // SHUTDOWN_TURN_DRAIN_MS is 10 * 60 * 1000 = 600000ms
  const shutdownDrainMs = 10 * 60 * 1000;
  assert.ok(
    timeoutSec * 1000 > shutdownDrainMs,
    `TimeoutStopSec=${timeoutSec}s must exceed SHUTDOWN_TURN_DRAIN_MS=${shutdownDrainMs}ms`,
  );
});

test('deploy refuses when an online runner in the last 24h is below candidate protocol floor (b05)', async () => {
  const f = await fixture();
  try {
    // Make the seeded machine "online in last 24h" with an old protocol.
    const recent = Date.now() - 60 * 60 * 1000; // 1 hour ago
    sqlite(
      f.db,
      `update machine set lastSeenAt=${recent}, online=1, capabilities='{"runnerProtocolVersion":3}' where id='m1'`,
    );
    const target = pushTarget(f, 'floor-refused-target');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr + result.stdout, /protocol|floor/i);
    assert.equal(serviceLog(f), '');
    assert.equal(readlinkSync(f.root), f.previousRelease);
  } finally {
    f.close();
  }
});

test('deploy allows when recent online runners meet candidate protocol floor (b05)', async () => {
  const f = await fixture();
  try {
    const recent = Date.now() - 60 * 60 * 1000;
    sqlite(
      f.db,
      `update machine set lastSeenAt=${recent}, online=1, capabilities='{"runnerProtocolVersion":5}' where id='m1'`,
    );
    const target = pushTarget(f, 'floor-ok-target');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('pending coordinator_input and unclaimed activeRun do not block precheck or deploy drain', async () => {
  const f = await fixture({ claimedSession: 1 });
  try {
    sqlite(f.db, `update chief_thread set activeRun='{"phase":"chief"}' where id='ts0'`);
    const pre = await f.run(DEPLOY, ['--precheck']);
    assert.equal(pre.status, 0, pre.stderr + pre.stdout);
    const target = pushTarget(f, 'pending-input-unblocked');
    const res = await f.run(DEPLOY, [target]);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});

test('claimed Coordinator activeRun with claimedAt still blocks precheck and deploy drain', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    sqlite(
      f.db,
      `insert or ignore into project (id, teamId, name) values ('p-test', 'team-test', 'p')`,
    );
    sqlite(
      f.db,
      `insert or ignore into chief (id, userId, teamId, createdAt) values ('chief-test', 'user-test', 'team-test', 0)`,
    );
    sqlite(
      f.db,
      `insert into chief_thread (id, chiefId, userId, teamId, title, createdAt, updatedAt, sessionRuntime, sessionId, sessionOpenedAt, activeRun, projectId)
       values ('t-claimed', 'chief-test', 'user-test', 'team-test', 't-claimed', ${now}, ${now}, 'pi', 'sess-claimed', ${now}, '{"phase":"chief","stepId":"s0","claimedAt":123}', 'p-test')`,
    );
    const pre = await f.run(DEPLOY, ['--precheck']);
    assert.equal(pre.status, 1, pre.stderr + pre.stdout);
    assert.match(pre.stdout + pre.stderr, /thread:t-claimed/);
  } finally {
    f.close();
  }
});

test('deploy reads MIN_SUPPORTED_RUNNER_PROTOCOL from runner-protocol.ts when machine-capabilities.ts re-exports it', async () => {
  const f = await fixture();
  try {
    const recent = Date.now() - 60 * 60 * 1000;
    const splitFiles = {
      'packages/shared/src/records/runner-protocol.ts':
        'export const RUNNER_PROTOCOL_VERSION = 6;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 5;\n',
      'packages/shared/src/records/machine-capabilities.ts':
        "export { MIN_SUPPORTED_RUNNER_PROTOCOL, RUNNER_PROTOCOL_VERSION } from './runner-protocol.js';\n",
    };

    sqlite(
      f.db,
      `update machine set lastSeenAt=${recent}, online=1, capabilities='{"runnerProtocolVersion":4}' where id='m1'`,
    );
    const refusedTarget = pushTarget(f, 'split-floor-refused', splitFiles);
    const refused = await f.run(DEPLOY, [refusedTarget]);
    assert.equal(refused.status, 2, refused.stderr + refused.stdout);
    assert.match(refused.stderr + refused.stdout, /MIN_SUPPORTED_RUNNER_PROTOCOL=5/);

    sqlite(
      f.db,
      `update machine set lastSeenAt=${recent}, online=1, capabilities='{"runnerProtocolVersion":5}' where id='m1'`,
    );
    const okTarget = pushTarget(f, 'split-floor-ok', splitFiles);
    const ok = await f.run(DEPLOY, [okTarget]);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), okTarget);
  } finally {
    f.close();
  }
});

test('the self-deploy timer runs the watcher right away when the user manager restarts', () => {
  const home = makeTestTempDir('install-self-deploy-');
  try {
    mkdirSync(join(home, 'deploy-build', 'scripts', 'ops', 'deploy'), { recursive: true });
    writeFileSync(join(home, 'deploy-build', 'scripts', 'ops', 'deploy', 'deploy-watch.sh'), '');
    writeFileSync(join(home, 'deploy.env'), '');
    execFileSync('bash', [INSTALL, '--env-file', join(home, 'deploy.env'), '--no-load'], {
      encoding: 'utf8',
      env: { PATH: `${dirname(process.execPath)}:${SYSTEM_PATH}`, HOME: home },
    });
    const repo = join(import.meta.dirname, '../../..');
    const timers = [
      join(home, '.config', 'systemd', 'user', 'cairn-self-deploy.timer'),
      ...git(repo, 'ls-files', '*.timer')
        .split('\n')
        .map((file) => join(repo, file)),
    ];
    for (const file of timers) {
      const timer = readFileSync(file, 'utf8');
      if (!/^Persistent=true$/m.test(timer)) continue;
      assert.match(
        timer,
        /^OnCalendar=/m,
        `${file}: Persistent=true on a boot-relative timer leaves it elapsed with no next run after the user manager restarts`,
      );
    }
  } finally {
    releaseTestTempDir(home);
  }
});

test('health check passes when /app returns 404 and /api/user/me returns 401', async () => {
  const f = await fixture();
  try {
    const target = pushTarget(f, 'api-only-target');
    const result = await f.run(DEPLOY, [target]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const record = JSON.parse(readFileSync(join(f.data, 'deploy.json'), 'utf8'));
    assert.equal(record.result, 'deployed');
    assert.equal(record.sha, target);
    assert.equal(readFileSync(join(f.root, 'DEPLOYED_SHA'), 'utf8').trim(), target);
  } finally {
    f.close();
  }
});
