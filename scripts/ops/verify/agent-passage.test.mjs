import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import { RUNNER_PATHS } from '../release/runner-release-decide.mjs';
import {
  assertSafeOutDir,
  createTargetClient,
  evaluateHealth,
  gitChangedPaths,
  langfuseObservationsPath,
  otlpTraceIdOfBuild,
  parseAccessTokenContent,
  parseArgs,
  RUNNER_RECLAIM_FAILURE_LIMIT,
  readRunnerProtocolFloor,
  redactReport,
  runApi,
  runCli,
  runHealth,
} from './agent-passage.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'agent-passage-test-') {
  const dir = realpathSync(makeTestTempDir(prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    releaseTestTempDir(dir);
  }
});

test('parseArgs parses all subcommands and flags', () => {
  const health = parseArgs([
    'health',
    '--target',
    'local',
    '--expect-sha',
    'abc1234',
    '--machine',
    'macmini',
    '--json',
  ]);
  assert.equal(health.command, 'health');
  assert.equal(health.target, 'local');
  assert.equal(health.expectSha, 'abc1234');
  assert.equal(health.machine, 'macmini');
  assert.equal(health.json, true);

  const journey = parseArgs([
    'top-journeys',
    '--target=local',
    '--live',
    '--own-stack',
    '--out=/tmp/ev-out',
    '--timeout-ms=12000',
    '--todo',
    'todo-1',
    '--session',
    'sess-1',
    '--thread',
    'chief-thread-1',
    '--project',
    'proj-1',
  ]);
  assert.equal(journey.command, 'top-journeys');
  assert.equal(journey.target, 'local');
  assert.equal(journey.live, true);
  assert.equal(journey.ownStack, true);
  assert.equal(journey.outDir, '/tmp/ev-out');
  assert.equal(journey.timeoutMs, 12000);
  assert.equal(journey.todoId, 'todo-1');
  assert.equal(journey.sessionId, 'sess-1');
  assert.equal(journey.threadId, 'chief-thread-1');
  assert.equal(journey.projectId, 'proj-1');
});

test('parseArgs rejects invalid commands, targets, and missing flag values', () => {
  assert.throws(() => parseArgs([]), /Missing command/);
  assert.throws(() => parseArgs(['unknown-cmd']), /Unknown command/);
  assert.throws(() => parseArgs(['health', '--target', 'staging']), /Invalid --target/);
  assert.throws(() => parseArgs(['health', '--expect-sha']), /requires a value/);
  assert.throws(() => parseArgs(['health', '--live=true']), /does not take a value/);
  assert.throws(() => parseArgs(['health', 'extra-arg']), /Unexpected arguments/);
});

test('parseArgs accepts api METHOD path with a JSON body', () => {
  const api = parseArgs([
    'api',
    '--target',
    'local',
    'POST',
    '/api/projects',
    '--json',
    '{"name":"probe"}',
  ]);
  assert.equal(api.command, 'api');
  assert.equal(api.target, 'local');
  assert.equal(api.method, 'POST');
  assert.equal(api.requestPath, '/api/projects');
  assert.deepEqual(api.body, { name: 'probe' });
  assert.equal(api.json, false);

  assert.throws(() => parseArgs(['api', 'GET']), /requires a path/);
  assert.throws(() => parseArgs(['api', 'GET', 'api/teams']), /starting with/);
  assert.throws(
    () => parseArgs(['api', 'GET', '/api/teams', '--json', '{oops}']),
    /Invalid --json/,
  );
});

test('OTel trace IDs match packages/shared/src/otel.ts derivation', () => {
  const expectedBuild = createHash('sha256')
    .update(JSON.stringify(['trace', 'sess-42']))
    .digest('hex')
    .slice(0, 32);

  assert.equal(otlpTraceIdOfBuild('sess-42'), expectedBuild);
  assert.equal(
    langfuseObservationsPath(expectedBuild),
    `/api/public/v2/observations?traceId=${expectedBuild}&fields=core,basic,metadata,usage,model`,
  );
});

test('redactReport scrubs secret keys and token patterns recursively', () => {
  const redacted = redactReport({
    token: 'secret-token-value',
    nested: {
      authToken: 'raw-auth-secret',
      bearerLine: 'header was Bearer abcdefgh12345678 in log',
      cairnKey: 'created cairn_secretkeyvalue1234',
      ghKey: ['ghp', '1234567890abcdef'].join('_'),
      safe: 'normal diagnostic text',
    },
    list: [{ apiKey: 'my-api-key' }, 'Bearer xyz123456789'],
  });

  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.nested.authToken, '[REDACTED]');
  assert.equal(redacted.nested.bearerLine, 'header was Bearer [REDACTED] in log');
  assert.equal(redacted.nested.cairnKey, 'created cairn_[REDACTED]');
  assert.equal(redacted.nested.ghKey, '[REDACTED_KEY]');
  assert.equal(redacted.nested.safe, 'normal diagnostic text');
  assert.equal(redacted.list[0].apiKey, '[REDACTED]');
  assert.equal(redacted.list[1], 'Bearer [REDACTED]');
});

test('assertSafeOutDir blocks docs/verify and allows external directories', () => {
  const fakeRepo = makeTempDir('agent-passage-repo-');
  assert.throws(
    () => assertSafeOutDir(join(fakeRepo, 'docs', 'verify', '123'), fakeRepo),
    /Refusing to write evidence inside/,
  );
  const allowed = assertSafeOutDir(join(fakeRepo, 'docs', 'verify-notes', 'run1'), fakeRepo);
  assert.equal(allowed, join(fakeRepo, 'docs', 'verify-notes', 'run1'));
});

test('gitChangedPaths returns runner pathspec diff lines and null on git failure', () => {
  const calls = [];
  const exec = (command, args) => {
    calls.push([command, args]);
    return 'apps/daemon/src/b.ts\n';
  };
  assert.deepEqual(gitChangedPaths('aaaaaaa', 'bbbbbbb', '/repo', exec), ['apps/daemon/src/b.ts']);
  assert.deepEqual(calls, [
    [
      'git',
      [
        '-C',
        '/repo',
        'diff',
        '--no-renames',
        '--name-only',
        'aaaaaaa',
        'bbbbbbb',
        '--',
        ...RUNNER_PATHS,
      ],
    ],
  ]);
  assert.equal(
    gitChangedPaths('aaaaaaa', 'bbbbbbb', '/repo', () => {
      throw new Error('unknown revision');
    }),
    null,
  );
});

test('evaluateHealth detects Coordinator core tool drop and local runner disconnection without own-computer gates', () => {
  const baseDiag = {
    status: 200,
    data: {
      coordinator: {
        offeredToolCount: 12,
        offeredTools: ['dispatch_task', 'steer_task', 'machine_browser_navigate'],
        coreToolsPresent: true,
        missingCoreTools: [],
      },
      machines: [
        { id: 'mac-1', name: 'Mac mini', kind: 'local', online: true, hubConnected: true },
      ],
    },
  };

  const ok = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: baseDiag,
    machines: [{ id: 'mac-1', name: 'Mac mini', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(ok.ok, true);

  const toolDrop = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        ...baseDiag.data,
        coordinator: {
          ...baseDiag.data.coordinator,
          coreToolsPresent: false,
          missingCoreTools: ['create_todo', 'todos'],
        },
      },
    },
    machines: [{ id: 'mac-1', name: 'Mac mini', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(toolDrop.ok, false);
  assert.match(toolDrop.errors.join('\n'), /Coordinator core tools missing: create_todo, todos/);

  const macDisconnected = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
        },
        machines: [
          {
            id: 'mac-1',
            name: 'Mac mini',
            kind: 'local',
            online: true,
            hubConnected: false,
            latestCliVersion: '0.2.3',
            capabilities: { tools: [], mcpServers: [], skills: [] },
          },
        ],
      },
    },
    machines: [{ id: 'mac-1', name: 'Mac mini', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(macDisconnected.ok, false);
  assert.match(macDisconnected.errors.join('\n'), /local runner disconnected/);
  assert.equal(
    macDisconnected.checks.some((c) => c.id === 'own-computer-ready'),
    false,
  );

  const placeholderOnly = evaluateHealth({
    target: 'local',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
        },
        machines: [
          {
            id: 'mac-placeholder',
            name: 'Mac mini',
            kind: 'local',
            online: false,
            hubConnected: false,
            latestCliVersion: null,
            capabilities: { tools: [], mcpServers: [], skills: [] },
          },
        ],
      },
    },
    machines: [{ id: 'mac-placeholder', name: 'Mac mini', kind: 'local', online: false }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(placeholderOnly.ok, true);

  const enrolledOffline = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
        },
        machines: [
          {
            id: 'mac-enrolled',
            name: 'Mac mini',
            kind: 'local',
            online: false,
            hubConnected: false,
            latestCliVersion: '0.1.800',
            capabilities: { tools: [], mcpServers: [], skills: [] },
          },
        ],
      },
    },
    machines: [{ id: 'mac-enrolled', name: 'Mac mini', kind: 'local', online: false }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(enrolledOffline.ok, false);
  assert.match(enrolledOffline.errors.join('\n'), /local runner disconnected/);
  assert.equal(
    enrolledOffline.checks.some((c) => c.id === 'own-computer-ready'),
    false,
  );

  const headlessOnline = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
        },
        machines: [
          {
            id: 'mac-headless',
            name: 'macmini.local',
            kind: 'local',
            online: true,
            hubConnected: true,
            latestCliVersion: '0.2.3',
            capabilities: { tools: [], mcpServers: [], skills: [] },
          },
        ],
      },
    },
    machines: [{ id: 'mac-headless', name: 'macmini.local', kind: 'local', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(headlessOnline.ok, true);

  const enrolledRemoteMac = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
        },
        machines: [
          {
            id: 'mac-headless',
            name: 'macmini.local',
            kind: 'local',
            online: true,
            hubConnected: true,
            latestCliVersion: '0.2.3',
            capabilities: { tools: [], mcpServers: [], skills: [] },
          },
          {
            id: 'mac-laptop',
            name: 'xmonsMac.local',
            kind: 'remote',
            online: true,
            hubConnected: true,
            latestCliVersion: '0.2.3',
            capabilities: {
              tools: [{ name: 'browser_navigate', ready: true }],
              mcpServers: [],
              skills: [],
            },
          },
        ],
      },
    },
    machines: [
      { id: 'mac-headless', name: 'macmini.local', kind: 'local', online: true },
      { id: 'mac-laptop', name: 'xmonsMac.local', kind: 'remote', online: true },
    ],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(enrolledRemoteMac.ok, true);
  assert.equal(
    enrolledRemoteMac.checks.some((c) => c.id === 'own-computer-ready'),
    false,
  );
  assert.equal(parseAccessTokenContent('# comment\nCAIRN_TOKEN="abc123def"\n'), 'abc123def');
  assert.equal(parseAccessTokenContent('baretokenvalue\n'), 'baretokenvalue');
});

test('evaluateHealth fails when a runner has failed every workspace reclaim sweep for a long stretch', () => {
  const input = (reclaimFailures) => ({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: { offeredToolCount: 10, coreToolsPresent: true, missingCoreTools: [] },
        machines: [],
      },
    },
    machines: [
      {
        id: 'm1',
        name: 'tw-dev',
        kind: 'remote',
        online: true,
        capabilities: {
          runnerProtocolVersion: 999,
          workspaceDisk: {
            freeMb: 9000,
            floorMb: 5120,
            blocked: false,
            reclaimed: 0,
            reclaimFailures,
          },
        },
      },
    ],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  const find = (report) => report.checks.find((c) => c.id === 'runner-reclaim:tw-dev');
  assert.equal(find(evaluateHealth(input(3)))?.ok, true);
  const failing = evaluateHealth(input(RUNNER_RECLAIM_FAILURE_LIMIT));
  assert.equal(find(failing)?.ok, false);
  assert.equal(failing.ok, false);
  assert.equal(find(evaluateHealth(input(undefined))), undefined);
});

test('evaluateHealth flags enrolled runners below the protocol or release floor, including offline machines', () => {
  const baseInput = {
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          offeredToolCount: 10,
          offeredTools: ['create_todo', 'todos'],
          coreToolsPresent: true,
          missingCoreTools: [],
        },
        machines: [],
      },
    },
    deployAlignment: { ok: true, checks: [], errors: [] },
  };
  const machine = ({ online = true, capabilities }) => ({
    id: 'mac-1',
    name: 'Mac mini',
    kind: 'local',
    online,
    capabilities,
  });
  const runnerCheck = (report) => report.checks.find((c) => c.id === 'runner-current:Mac mini');

  const staleProtocol = evaluateHealth({
    ...baseInput,
    machines: [
      machine({
        capabilities: { runnerProtocolVersion: 0, runnerReleaseVersion: '0.1.1300' },
      }),
    ],
    runnerFloor: { protocol: 1, latestRelease: '0.1.1300' },
  });
  assert.equal(runnerCheck(staleProtocol)?.ok, false);
  assert.match(staleProtocol.errors.join('\n'), /Mac mini/);
  assert.match(staleProtocol.errors.join('\n'), /protocol=0/);
  assert.match(staleProtocol.errors.join('\n'), /floor protocol=1/);

  const staleRelease = evaluateHealth({
    ...baseInput,
    machines: [
      machine({
        capabilities: { runnerProtocolVersion: 1, runnerReleaseVersion: '0.1.1263' },
      }),
    ],
    runnerFloor: { protocol: 1, latestRelease: '0.1.1300' },
  });
  assert.equal(runnerCheck(staleRelease)?.ok, false);
  assert.match(staleRelease.errors.join('\n'), /release=0\.1\.1263/);
  assert.match(staleRelease.errors.join('\n'), /latestRelease=0\.1\.1300/);

  const currentRunner = evaluateHealth({
    ...baseInput,
    machines: [
      machine({
        capabilities: { runnerProtocolVersion: 1, runnerReleaseVersion: '0.1.1300' },
      }),
    ],
    runnerFloor: { protocol: 1, latestRelease: '0.1.1300' },
  });
  assert.equal(runnerCheck(currentRunner)?.ok, true);

  const offlineStale = evaluateHealth({
    ...baseInput,
    machines: [
      machine({
        online: false,
        capabilities: { runnerProtocolVersion: 1, runnerReleaseVersion: '0.1.1263' },
      }),
    ],
    runnerFloor: { protocol: 1, latestRelease: '0.1.1300' },
  });
  assert.equal(runnerCheck(offlineStale)?.ok, true);
  assert.match(runnerCheck(offlineStale)?.detail, /\(offline\)/);
  assert.doesNotMatch(offlineStale.errors.join('\n'), /Runner stale/);

  const hotUpdated = evaluateHealth({
    ...baseInput,
    machines: [
      machine({
        capabilities: {
          runnerProtocolVersion: 1,
          runnerReleaseVersion: '0.2.0-hot.20261210234536.gabcdef1',
        },
      }),
    ],
    runnerFloor: { protocol: 1, latestRelease: '0.1.1300' },
  });
  assert.equal(runnerCheck(hotUpdated)?.ok, true);

  const prerelease = evaluateHealth({
    ...baseInput,
    machines: [
      machine({
        capabilities: { runnerProtocolVersion: 1, runnerReleaseVersion: '0.1.1300-rc.1' },
      }),
    ],
    runnerFloor: { protocol: 1, latestRelease: '0.1.1300' },
  });
  assert.equal(runnerCheck(prerelease)?.ok, false);
});

test('runner self-update grace: a runner behind a young release is PENDING, past 45 minutes it FAILs naming the lag', () => {
  const now = Date.parse('2026-12-18T01:00:00Z');
  const minutesAgo = (m) => new Date(now - m * 60_000).toISOString();
  const baseInput = {
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: { offeredToolCount: 1, coreToolsPresent: true, missingCoreTools: [] },
        machines: [],
      },
    },
    deployAlignment: { ok: true, checks: [], errors: [] },
    now,
  };
  const machine = (protocol, release) => ({
    id: 'mac-1',
    name: 'Mac mini',
    kind: 'local',
    online: true,
    capabilities: { runnerProtocolVersion: protocol, runnerReleaseVersion: release },
  });
  const runnerCheck = (report) => report.checks.find((c) => c.id === 'runner-current:Mac mini');
  const floor = (publishedMinutesAgo) => ({
    protocol: 1,
    latestRelease: '0.1.1388',
    latestPublishedAt: minutesAgo(publishedMinutesAgo),
  });

  const young = evaluateHealth({
    ...baseInput,
    machines: [machine(1, '0.1.1387')],
    runnerFloor: floor(44),
  });
  assert.equal(runnerCheck(young)?.pending, true);
  assert.equal(runnerCheck(young)?.ok, true);
  assert.match(runnerCheck(young)?.detail ?? '', /PENDING/);
  assert.deepEqual(young.errors, []);
  assert.equal(young.ok, true);
  assert.equal(young.pending, true);

  const old = evaluateHealth({
    ...baseInput,
    machines: [machine(1, '0.1.1387')],
    runnerFloor: floor(46),
  });
  assert.equal(runnerCheck(old)?.ok, false);
  assert.notEqual(runnerCheck(old)?.pending, true);
  assert.equal(old.ok, false);
  assert.match(old.errors.join('\n'), /behind latestRelease for 46 min/);

  const protocolShort = evaluateHealth({
    ...baseInput,
    machines: [machine(0, '0.1.1387')],
    runnerFloor: floor(1),
  });
  assert.equal(runnerCheck(protocolShort)?.ok, true);
  assert.equal(runnerCheck(protocolShort)?.pending, true);

  const caughtUp = evaluateHealth({
    ...baseInput,
    machines: [machine(1, '0.1.1388')],
    runnerFloor: floor(1),
  });
  assert.equal(runnerCheck(caughtUp)?.pending, undefined);
  assert.equal(caughtUp.pending, false);
});

test('local client changedPaths uses repo git with runner pathspecs', async () => {
  const runDir = makeTempDir('agent-passage-local-client-');
  const repoRoot = realpathSync(new URL('../../..', import.meta.url));
  writeFileSync(
    join(runDir, 'ports.json'),
    JSON.stringify({
      worktree: repoRoot,
      stackId: 'agent-passage-test',
      serverPort: 1,
      homeDir: join(runDir, 'home'),
    }),
  );
  const execCalls = [];
  const client = await createTargetClient(
    { target: 'local' },
    {
      repoRoot,
      env: { VERIFY_RUN_DIR: runDir },
      execFileSyncFn: (command, args) => {
        execCalls.push([command, args]);
        return 'apps/daemon/src/b.ts\n';
      },
    },
  );

  assert.deepEqual(client.changedPaths('aaaaaaa', 'bbbbbbb'), ['apps/daemon/src/b.ts']);
  assert.deepEqual(execCalls, [
    [
      'git',
      [
        '-C',
        repoRoot,
        'diff',
        '--no-renames',
        '--name-only',
        'aaaaaaa',
        'bbbbbbb',
        '--',
        ...RUNNER_PATHS,
      ],
    ],
  ]);
});

/**
 * A local stack after OAR: tasks run as worker sessions (`/api/oar/sessions/:id`), the retired
 * build/step routes answer 404 like any unknown path, and the `step` table is never written.
 */
function createMockClient({
  target = 'local',
  coreToolsPresent = true,
  missingCoreTools = [],
  hubConnected = true,
  runnerSha = 'aaaabbbbccccdddd',
  deploySha = 'aaaabbbbccccdddd',
  machines = null,
  projects = [{ id: 'proj-1', name: 'Demo', archivedAt: null }],
  sessionStatus = 'completed',
  errorMessage = null,
  sessionMachineId = 'machine-1',
  ancestorResult = true,
} = {}) {
  const calls = [];
  let deletedTodo = false;
  let deletedProject = false;
  let madeTodo = null;
  let lastPrompt = '[passage-probe] passage-1';
  const sessions = new Map();
  const workerSession = (id) => ({
    id,
    teamId: 'team-1',
    kind: 'worker',
    runtime: 'antigravity',
    runtimeSessionId: null,
    machineId: sessionMachineId,
    status: sessionStatus,
    runEpoch: 1,
    nextGlobalSeq: 3,
    epochCursors: {},
    checkpointEveryRecords: 1000,
    disposeAfterIdleMs: null,
    createdAt: 1500,
    updatedAt: 1800,
    closedAt: 1800,
  });
  sessions.set('sess-1', workerSession('sess-1'));
  const probeTodo = () => ({
    id: 'todo-probe-1',
    projectId: 'proj-1',
    title: `[passage-probe] ${/passage-\d+/.exec(lastPrompt)?.[0] ?? 'passage-1'}`,
    spec: lastPrompt,
    phase: 'building',
    latestBuildId: 'sess-1',
    oarSessionId: 'sess-1',
  });

  return {
    calls,
    get deletedTodo() {
      return deletedTodo;
    },
    get deletedProject() {
      return deletedProject;
    },
    target,
    baseUrl: 'http://127.0.0.1:8791',
    async requestJson(method, path, body) {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/api/user/me') {
        return { status: 200, data: { id: 'owner-1', displayName: 'Owner' }, text: '{}' };
      }
      if (method === 'GET' && path === '/api/server/deploy') {
        return { status: 200, data: { deployed: { sha: deploySha } }, text: '{}' };
      }
      if (method === 'GET' && path === '/api/server/version') {
        return {
          status: 200,
          data: { version: '0.1.0', commit: deploySha.slice(0, 7), busy: false },
          text: '{}',
        };
      }
      if (method === 'GET' && path === '/api/teams') {
        return { status: 200, data: [{ id: 'team-1', name: 'Team' }], text: '[]' };
      }
      if (method === 'GET' && path === '/api/teams/team-1/machines') {
        return {
          status: 200,
          data: machines ?? [
            {
              id: 'machine-1',
              name: 'Mac mini',
              kind: 'local',
              online: true,
              capabilities: {
                runnerProtocolVersion: 99,
                runnerReleaseVersion: `0.2.0-hot.g${runnerSha.slice(0, 7)}`,
              },
            },
          ],
          text: '[]',
        };
      }
      if (method === 'GET' && path === '/api/teams/team-1/chief/diagnostics') {
        return {
          status: 200,
          data: {
            threadId: 'chief-thread-1',
            coordinator: {
              offeredToolCount: coreToolsPresent ? 10 : 5,
              offeredTools: coreToolsPresent ? ['dispatch_task', 'todos'] : [],
              coreToolsPresent,
              missingCoreTools,
            },
            machines: [
              {
                id: 'machine-1',
                name: 'Mac mini',
                kind: 'local',
                online: true,
                hubConnected,
              },
            ],
            recentFailures: [],
          },
          text: '{}',
        };
      }
      if (method === 'GET' && path.startsWith('/api/teams/team-1/chief/threads')) {
        return { status: 200, data: [{ id: 'chief-thread-1' }], text: '[]' };
      }
      if (method === 'GET' && path.startsWith('/api/teams/team-1/chief')) {
        return { status: 200, data: { chief: { id: 'chief-1' } }, text: '{}' };
      }
      if (method === 'GET' && path === '/api/projects') {
        return {
          status: 200,
          data: projects,
          text: JSON.stringify(projects),
        };
      }
      if (method === 'POST' && path === '/api/projects') {
        if (body?.repoKind === 'hosted' || body?.kind === 'hosted') {
          const text = JSON.stringify({
            error:
              'invalid body at repoKind: hosted projects are read-only; new hosted projects cannot be created',
          });
          return { status: 400, data: JSON.parse(text), text };
        }
        return {
          status: 201,
          data: { id: 'proj-probe-1', name: body?.name ?? 'passage-probe', archivedAt: null },
          text: '{}',
        };
      }
      if (method === 'DELETE' && path.startsWith('/api/projects/')) {
        deletedProject = true;
        return { status: 204, data: null, text: '' };
      }
      const createTodoMatch = /^\/api\/projects\/([^/]+)\/todos$/.exec(path);
      if (method === 'POST' && createTodoMatch !== null) {
        madeTodo = {
          id: 'todo-made-1',
          projectId: createTodoMatch[1],
          title: body?.title,
          phase: 'todo',
          latestBuildId: null,
        };
        return {
          status: 201,
          data: madeTodo,
          text: '{}',
        };
      }
      if (method === 'POST' && path === '/api/teams/team-1/chief/threads') {
        lastPrompt = typeof body?.content === 'string' ? body.content : lastPrompt;
        return {
          status: 201,
          data: {
            thread: { id: 'chief-thread-1' },
            message: { id: 'cmsg-1', role: 'user', createdAt: 1000 },
          },
          text: '{}',
        };
      }
      if (method === 'GET' && path === '/api/todos?teamId=team-1') {
        return {
          status: 200,
          data: madeTodo ? [probeTodo(), madeTodo] : [probeTodo()],
          text: '[]',
        };
      }
      if (method === 'GET' && path === '/api/todos/todo-probe-1') {
        return { status: 200, data: probeTodo(), text: '{}' };
      }
      if (method === 'GET' && path === '/api/todos/todo-made-1') {
        return {
          status: 200,
          data: { id: 'todo-made-1', projectId: 'proj-1', phase: 'todo', latestBuildId: null },
          text: '{}',
        };
      }
      if (method === 'POST' && path === '/api/oar/worker-sessions') {
        const session = workerSession('sess-probe-1');
        sessions.set(session.id, session);
        return {
          status: 200,
          data: {
            requestId: body?.clientMessageId ?? session.id,
            workerSessionId: session.id,
            machineId: body?.machineId,
            status: 'opening',
            session: { ...session, status: 'opening', closedAt: null },
          },
          text: '{}',
        };
      }
      const sessionPath = /^\/api\/oar\/sessions\/([^/?]+)$/.exec(path);
      if (method === 'GET' && sessionPath !== null && sessions.has(sessionPath[1])) {
        return { status: 200, data: { session: sessions.get(sessionPath[1]) }, text: '{}' };
      }
      const runPath = /^\/api\/teams\/team-1\/runs\/([^/?]+)$/.exec(path);
      if (method === 'GET' && runPath !== null && sessions.has(runPath[1])) {
        return {
          status: 200,
          data: {
            id: runPath[1],
            kind: 'task',
            status: sessionStatus === 'failed' ? 'failed' : 'done',
            failure: sessionStatus === 'failed' ? { text: errorMessage, itemId: null } : null,
          },
          text: '{}',
        };
      }
      if (method === 'GET' && path === '/api/conversations/chief-thread-1/messages') {
        return {
          status: 200,
          data: {
            messages: [
              {
                id: 'cmsg-2',
                role: 'assistant',
                content: 'Completed todo-probe-1 with Bearer leaked_secret_token_12345',
                createdAt: 2000,
              },
            ],
          },
          text: '{}',
        };
      }
      if (method === 'DELETE' && path.startsWith('/api/todos/')) {
        deletedTodo = true;
        return { status: 204, data: null, text: '' };
      }
      return { status: 404, data: { error: 'Not found' }, text: '' };
    },
    queryDb(sql, params = []) {
      if (sql.includes('FROM chief_message WHERE id = ?')) {
        return {
          ok: true,
          rows: [{ id: params[0], threadId: 'chief-thread-1', role: 'user', createdAt: 1000 }],
        };
      }
      if (sql.includes('FROM todo WHERE id = ?')) {
        return {
          ok: true,
          rows: [
            {
              id: params[0],
              title: '[passage-probe]',
              phase: 'building',
              seqNum: 1,
              latestBuildId: 'sess-1',
            },
          ],
        };
      }
      if (sql.includes('FROM session WHERE id = ?')) {
        const session = sessions.get(params[0]);
        return { ok: true, rows: session === undefined ? [] : [session] };
      }
      if (sql.includes('FROM session')) {
        return { ok: true, rows: [...sessions.values()] };
      }
      if (sql.includes('FROM step') || sql.includes('FROM build')) {
        return { ok: true, rows: [] };
      }
      return { ok: true, rows: [{ count: 1 }] };
    },
    readDeployArtifacts() {
      return {
        deployedShaFile: deploySha,
        deployJson: { sha: deploySha },
        localHeadSha: deploySha,
      };
    },
    tailLogs() {
      return {
        serverErr: 'err line with cairn_leak1234567890',
        serverOut: 'server started',
        daemonLog: 'daemon connected',
      };
    },
    isAncestor() {
      return ancestorResult;
    },
    readDeployedProtocolFloor: () => 9,
    async cleanup() {},
  };
}

const retiredBuildRoutes = (calls) =>
  calls.filter(({ path }) => /^\/api\/builds\/|^\/api\/projects\/[^/]+\/builds/.test(path));

test('runCli top-journeys --live follows the Coordinator-dispatched worker session, cleans up, and writes redacted result.json', async () => {
  const outDir = makeTempDir('agent-passage-out-');
  const mockClient = createMockClient();
  const { exitCode, report } = await runCli(
    [
      'top-journeys',
      '--target',
      'local',
      '--live',
      '--expect-sha',
      'aaaabbbb',
      '--timeout-ms',
      '2000',
      '--out',
      outDir,
    ],
    { createClient: async () => mockClient },
  );

  assert.equal(report.error, null);
  assert.equal(exitCode, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.stages.map((s) => s.stage),
    ['health', 'coordinator-task', 'computer-run', 'chat-result'],
  );
  assert.equal(report.stages[1].result.sessionId, 'sess-1');
  assert.equal(report.stages[1].result.workerSession.status, 'completed');
  assert.equal(report.stages[2].result.sessionId, 'sess-1');
  assert.equal(report.stages[2].result.sessionStatus, 'completed');
  assert.equal(report.stages[2].result.machineId, 'machine-1');
  assert.deepEqual(retiredBuildRoutes(mockClient.calls), []);
  assert.equal(mockClient.deletedTodo, true);
  assert.equal(mockClient.deletedProject, false);

  const written = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
  assert.equal(written.ok, true);
  assert.equal(written.stages[2].result.traceId, otlpTraceIdOfBuild('sess-1'));
});

test('runCli top-journeys on an empty stack creates a non-hosted probe project and cleans it up on exit', async () => {
  const mockClient = createMockClient({ projects: [] });
  const { exitCode, report } = await runCli(
    ['top-journeys', '--target', 'local', '--expect-sha', 'aaaabbbb', '--timeout-ms', '2000'],
    { createClient: async () => mockClient },
  );

  assert.equal(report.error, null);
  assert.equal(exitCode, 0);
  assert.equal(report.ok, true);
  const createCall = mockClient.calls.find(
    ({ method, path }) => method === 'POST' && path === '/api/projects',
  );
  assert.ok(createCall, 'expected POST /api/projects when stack has no active project');
  assert.notEqual(createCall.body?.repoKind, 'hosted');
  assert.notEqual(createCall.body?.kind, 'hosted');
  assert.equal(mockClient.deletedTodo, true);
  assert.equal(mockClient.deletedProject, true);
});

test('ops scripts never pass retired hosted repoKind when creating projects', () => {
  const dirs = [new URL('../', import.meta.url)];
  for (const dirUrl of dirs) {
    for (const entry of readdirSync(dirUrl)) {
      if (!entry.endsWith('.mjs') || entry.endsWith('.test.mjs')) continue;
      const src = readFileSync(new URL(entry, dirUrl), 'utf8');
      assert.doesNotMatch(
        src,
        /\b(?:repoKind|kind)\s*:\s*['"]hosted['"]/,
        `${entry} must not pass retired hosted repoKind`,
      );
    }
  }
});

test('computer-run --live dispatches a read-only probe worker on the target machine and waits for its session', async () => {
  const mockClient = createMockClient();
  const { exitCode, report } = await runCli(
    [
      'computer-run',
      '--target',
      'local',
      '--live',
      '--machine',
      'Mac mini',
      '--timeout-ms',
      '2000',
    ],
    { createClient: async () => mockClient },
  );

  assert.equal(report.error ?? null, null);
  assert.equal(exitCode, 0);
  assert.equal(report.sessionId, 'sess-probe-1');
  assert.equal(report.sessionStatus, 'completed');
  assert.equal(report.traceId, otlpTraceIdOfBuild('sess-probe-1'));
  const dispatch = mockClient.calls.find(
    ({ method, path }) => method === 'POST' && path === '/api/oar/worker-sessions',
  );
  assert.equal(dispatch.body.machineId, 'machine-1');
  assert.match(dispatch.body.prompt, /read-only/i);
  assert.deepEqual(retiredBuildRoutes(mockClient.calls), []);
});

test('runCli top-journeys runs diagnose on a failed worker session and redacts logs', async () => {
  const outDir = makeTempDir('agent-passage-fail-');
  const mockClient = createMockClient({
    sessionStatus: 'failed',
    errorMessage: 'Runner exited with Bearer secret_should_redact_123',
  });

  const { exitCode, report } = await runCli(
    ['top-journeys', '--target', 'local', '--live', '--timeout-ms', '2000', '--out', outDir],
    { createClient: async () => mockClient },
  );

  assert.equal(exitCode, 1);
  assert.equal(report.ok, false);
  assert.match(report.error, /Worker session sess-1 failed: Runner exited/);
  assert.equal(mockClient.deletedTodo, true);
  assert.equal(mockClient.deletedProject, false);
  assert.ok(report.diagnosis);
  assert.deepEqual(
    report.diagnosis.workerSessions.map((row) => [row.id, row.status]),
    [['sess-1', 'failed']],
  );
  assert.equal(report.diagnosis.traceId, otlpTraceIdOfBuild('sess-1'));
  assert.match(report.diagnosis.langfusePath, /\/api\/public\/v2\/observations\?traceId=/);
  assert.equal(report.diagnosis.logs.serverErr, 'err line with cairn_[REDACTED]');
  assert.equal(JSON.stringify(report).includes('secret_should_redact_123'), false);
});

test('runCli top-journeys triggers diagnose when Coordinator loses tools', async () => {
  const toolDropClient = createMockClient({
    coreToolsPresent: false,
    missingCoreTools: ['create_todo'],
  });
  const res1 = await runCli(['top-journeys', '--target', 'local'], {
    createClient: async () => toolDropClient,
  });
  assert.equal(res1.exitCode, 1);
  assert.equal(res1.report.stages[0].stage, 'health');
  assert.equal(res1.report.stages[0].ok, false);
  assert.equal(res1.report.diagnosis.coreToolsPresent, false);
});

test('api passes method, path and JSON body through and exits non-zero on an HTTP error', async () => {
  const calls = [];
  const okClient = {
    target: 'local',
    async requestJson(method, path, body) {
      calls.push({ method, path, body });
      return { status: 200, data: { id: 'u1', displayName: 'Owner' }, text: '{}' };
    },
    async cleanup() {},
  };
  const ok = await runApi(okClient, parseArgs(['api', 'GET', '/api/user/me']));
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, [{ method: 'GET', path: '/api/user/me', body: undefined }]);

  const post = await runApi(
    okClient,
    parseArgs(['api', 'POST', '/api/projects', '--json', '{"name":"probe"}']),
  );
  assert.equal(post.ok, true);
  assert.deepEqual(calls.at(-1), {
    method: 'POST',
    path: '/api/projects',
    body: { name: 'probe' },
  });

  const failClient = {
    target: 'local',
    async requestJson() {
      return { status: 404, data: { error: 'missing' }, text: '{"error":"missing"}' };
    },
    async cleanup() {},
  };
  const failed = await runApi(failClient, parseArgs(['api', 'GET', '/api/nope']));
  assert.equal(failed.ok, false);
  assert.equal(failed.command, 'api');
});

test('parseArgs and launchEnvForOptions handle --real-mac-runner only on local isolated stacks', async () => {
  const local = parseArgs(['health', '--target', 'local', '--real-mac-runner']);
  assert.equal(local.realMacRunner, true);
  assert.equal(local.ownStack, false);
  assert.throws(
    () => parseArgs(['health', '--target', 'prod', '--real-mac-runner']),
    /--target prod.*retired/i,
  );
  assert.throws(() => parseArgs(['health', '--real-mac-runner=true']), /does not take a value/);

  const { launchEnvForOptions } = await import('./agent-passage.mjs');
  const childEnv = launchEnvForOptions(local, { HOME: '/tmp/h' });
  assert.equal(childEnv.VERIFY_REAL_MAC_RUNNER, '1');
  assert.equal(
    launchEnvForOptions(parseArgs(['health']), { HOME: '/tmp/h' }).VERIFY_REAL_MAC_RUNNER,
    undefined,
  );

  const missingRunner = evaluateHealth({
    target: 'local',
    userMe: { status: 200, data: { displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: { coordinator: { coreToolsPresent: true, offeredToolCount: 10 }, machines: [] },
    },
    machines: [],
    realMacRunner: true,
  });
  assert.equal(missingRunner.ok, false);
  assert.equal(missingRunner.checks.find((c) => c.id === 'real-mac-runner-online')?.ok, false);
});

test('runHealth fails when an active local project points to a missing localPath', async () => {
  const { runHealth } = await import('./agent-passage.mjs');
  const fakeClient = {
    target: 'local',
    repoRoot: process.cwd(),
    readDeployArtifacts: () => ({ deployedShaFile: null, deployJson: null, localHeadSha: null }),
    isAncestor: () => true,
    async requestJson(_method, path) {
      if (path === '/api/user/me') return { status: 200, data: { displayName: 'Owner' } };
      if (path === '/api/server/deploy') return { status: 200, data: {} };
      if (path === '/api/server/version') return { status: 200, data: {} };
      if (path === '/api/teams') return { status: 200, data: [{ id: 'team-1' }] };
      if (path === '/api/teams/team-1/machines') return { status: 200, data: [] };
      if (path === '/api/teams/team-1/chief/diagnostics') {
        return {
          status: 200,
          data: { coordinator: { coreToolsPresent: true, offeredToolCount: 10 }, machines: [] },
        };
      }
      if (path === '/api/teams/team-1/projects') {
        return {
          status: 200,
          data: [
            {
              id: 'proj-missing',
              name: 'Cairn',
              repoKind: 'local',
              localPath: '/tmp/nonexistent-cairn-local-path-s192',
              baseBranch: 'main',
              archivedAt: null,
            },
          ],
        };
      }
      return { status: 404, data: null };
    },
  };
  const report = await runHealth(fakeClient, {});
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((c) => c.id === 'project-local-path')?.ok, false);
  assert.match(report.errors.join('\n'), /missing localPath/);
});

test('runHealth skips remote-machine local projects and flags missing local or unknown machine bindings', async () => {
  const mkClient = (projects) => ({
    target: 'prod',
    repoRoot: '/tmp/nonexistent-repo-root-s192',
    readDeployArtifacts: () => ({ deployedShaFile: null, deployJson: null, localHeadSha: null }),
    isAncestor: () => true,
    async requestJson(_method, path) {
      if (path === '/api/user/me') return { status: 200, data: { displayName: 'Owner' } };
      if (path === '/api/server/deploy') return { status: 200, data: {} };
      if (path === '/api/server/version') return { status: 200, data: {} };
      if (path === '/api/teams') return { status: 200, data: [{ id: 'team-1' }] };
      if (path === '/api/teams/team-1/machines') {
        return {
          status: 200,
          data: [
            { id: 'm-tw', name: 'tw-dev', online: true, protocolVersion: 6 },
            { id: 'm-mini', name: 'macmini.local', online: true, protocolVersion: 6 },
          ],
        };
      }
      if (path === '/api/teams/team-1/chief/diagnostics') {
        return {
          status: 200,
          data: { coordinator: { coreToolsPresent: true, offeredToolCount: 10 }, machines: [] },
        };
      }
      if (path === '/api/teams/team-1/projects') return { status: 200, data: projects };
      return { status: 404, data: null };
    },
  });

  const remotePass = await runHealth(
    mkClient([
      {
        id: 'proj-remote',
        name: 'Peer Swarm 实测仓',
        repoKind: 'local',
        localPath: '/Users/alice/nonexistent-on-tw-dev',
        localMachineId: 'm-mini',
        baseBranch: 'main',
        archivedAt: null,
      },
    ]),
    { host: 'tw-dev' },
  );
  const remoteCheck = remotePass.checks.find((c) => c.id === 'project-local-path');
  assert.equal(remoteCheck?.ok, true);
  assert.match(remoteCheck?.detail ?? '', /remote skipped: Peer Swarm 实测仓@macmini\.local/);

  const localFail = await runHealth(
    mkClient([
      {
        id: 'proj-local-missing',
        name: 'Local Missing',
        repoKind: 'local',
        localPath: '/tmp/nonexistent-cairn-local-path-tw',
        localMachineId: 'm-tw',
        baseBranch: 'main',
        archivedAt: null,
      },
    ]),
    { host: 'tw-dev' },
  );
  assert.equal(localFail.ok, false);
  assert.equal(localFail.checks.find((c) => c.id === 'project-local-path')?.ok, false);
  assert.match(localFail.errors.join('\n'), /missing localPath/);

  const unknownMachineFail = await runHealth(
    mkClient([
      {
        id: 'proj-unknown-machine',
        name: 'Ghost Machine',
        repoKind: 'local',
        localPath: '/Users/alice/ghost',
        localMachineId: 'm-missing',
        baseBranch: 'main',
        archivedAt: null,
      },
    ]),
    { host: 'tw-dev' },
  );
  assert.equal(unknownMachineFail.ok, false);
  assert.equal(unknownMachineFail.checks.find((c) => c.id === 'project-local-path')?.ok, false);
  assert.match(unknownMachineFail.errors.join('\n'), /unknown localMachineId m-missing/);
});

test('readRunnerProtocolFloor reads runner-protocol.ts and falls back to legacy machine-capabilities.ts', () => {
  const realRoot = join(import.meta.dirname, '../../..');
  assert.ok(readRunnerProtocolFloor(realRoot) >= 5);

  const splitRoot = makeTempDir('protocol-split-');
  const splitRecords = join(splitRoot, 'packages/shared/src/records');
  mkdirSync(splitRecords, { recursive: true });
  writeFileSync(
    join(splitRecords, 'runner-protocol.ts'),
    'export const RUNNER_PROTOCOL_VERSION = 6;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 5;\n',
  );
  writeFileSync(
    join(splitRecords, 'machine-capabilities.ts'),
    "export { RUNNER_PROTOCOL_VERSION, MIN_SUPPORTED_RUNNER_PROTOCOL } from './runner-protocol.js';\n",
  );
  assert.equal(readRunnerProtocolFloor(splitRoot), 6);

  const legacyRoot = makeTempDir('protocol-legacy-');
  const legacyRecords = join(legacyRoot, 'packages/shared/src/records');
  mkdirSync(legacyRecords, { recursive: true });
  writeFileSync(
    join(legacyRecords, 'machine-capabilities.ts'),
    'export const RUNNER_PROTOCOL_VERSION = 4;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 3;\n',
  );
  assert.equal(readRunnerProtocolFloor(legacyRoot), 4);
});

function seedLocalProjectCheckout(prefix) {
  const root = realpathSync(makeTestTempDir(prefix));
  const git = (cwd, args) =>
    execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    });
  const remote = join(root, 'remote.git');
  const checkout = join(root, 'checkout');
  const peer = join(root, 'peer');
  git(root, ['init', '--bare', '-b', 'main', remote]);
  git(root, ['clone', remote, checkout]);
  git(checkout, ['commit', '--allow-empty', '-m', 'seed']);
  git(checkout, ['push', 'origin', 'main']);
  git(root, ['clone', remote, peer]);
  return { git, checkout, peer, root };
}

async function localProjectCheck(localPath) {
  const { runHealth } = await import('./agent-passage.mjs');
  const report = await runHealth(
    {
      target: 'prod',
      repoRoot: '/tmp/nonexistent-repo-root-local-base',
      readDeployArtifacts: () => ({ deployedShaFile: null, deployJson: null, localHeadSha: null }),
      isAncestor: () => true,
      async requestJson(_method, path) {
        if (path === '/api/user/me') return { status: 200, data: { displayName: 'Owner' } };
        if (path === '/api/server/deploy') return { status: 200, data: {} };
        if (path === '/api/server/version') return { status: 200, data: {} };
        if (path === '/api/teams') return { status: 200, data: [{ id: 'team-1' }] };
        if (path === '/api/teams/team-1/machines') return { status: 200, data: [] };
        if (path === '/api/teams/team-1/chief/diagnostics') {
          return {
            status: 200,
            data: { coordinator: { coreToolsPresent: true, offeredToolCount: 10 }, machines: [] },
          };
        }
        if (path === '/api/teams/team-1/projects') {
          return {
            status: 200,
            data: [
              {
                id: 'p1',
                name: 'Cairn',
                repoKind: 'local',
                localPath,
                baseBranch: 'main',
                archivedAt: null,
              },
            ],
          };
        }
        return { status: 404, data: null };
      },
    },
    {},
  );
  return report.checks.find((c) => c.id === 'project-local-path');
}

test('project-local-path passes when the local base is only behind origin', async () => {
  const { git, checkout, peer } = seedLocalProjectCheckout('health-behind-');
  git(peer, ['commit', '--allow-empty', '-m', 'next']);
  git(peer, ['push', 'origin', 'main']);
  const check = await localProjectCheck(checkout);
  assert.equal(check?.ok, true, check?.detail);
});

test('project-local-path fails when the local base has commits origin lacks', async () => {
  const { git, checkout, peer } = seedLocalProjectCheckout('health-diverged-');
  git(peer, ['commit', '--allow-empty', '-m', 'remote side']);
  git(peer, ['push', 'origin', 'main']);
  git(checkout, ['commit', '--allow-empty', '-m', 'local only']);
  const check = await localProjectCheck(checkout);
  assert.equal(check?.ok, false);
  assert.match(check?.detail ?? '', /1 commit\(s\) not on origin\/main; it cannot fast-forward/);
});

test('evaluateHealth fails when a desktop platform stopped publishing', () => {
  const report = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    desktopLag: [
      {
        id: 'desktop-release-current:macos-aarch64',
        ok: false,
        detail: 'missing changes from 49h ago',
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.ok(report.checks.some((c) => c.id === 'desktop-release-current:macos-aarch64' && !c.ok));
  assert.ok(report.errors.some((e) => /Desktop release stalled/.test(e)));
});

test('runner protocol floor comes from the deployed commit, not the gate worktree', () => {
  const root = makeTempDir('protocol-deployed-');
  const records = join(root, 'packages/shared/src/records');
  mkdirSync(records, { recursive: true });
  writeFileSync(
    join(records, 'runner-protocol.ts'),
    'export const RUNNER_PROTOCOL_VERSION = 9;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 8;\n',
  );
  const exec = (cmd, args) => {
    assert.equal(cmd, 'git');
    assert.deepEqual(args, [
      '-C',
      root,
      'show',
      'abc1234:packages/shared/src/records/runner-protocol.ts',
    ]);
    return 'export const RUNNER_PROTOCOL_VERSION = 8;\n';
  };
  assert.equal(readRunnerProtocolFloor(root, { deployedSha: 'abc1234', exec }), 8);
  assert.equal(
    readRunnerProtocolFloor(root, {
      deployedSha: 'missing',
      exec: () => {
        throw new Error('bad revision');
      },
    }),
    null,
  );
});

test('a runner below the protocol floor gets the self-update window; a published release below the floor fails', () => {
  const now = Date.parse('2026-12-19T14:00:00Z');
  const minutesAgo = (m) => new Date(now - m * 60_000).toISOString();
  const baseInput = {
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: { offeredToolCount: 1, coreToolsPresent: true, missingCoreTools: [] },
        machines: [],
      },
    },
    deployAlignment: { ok: true, checks: [], errors: [] },
    now,
  };
  const machine = (protocol, release) => ({
    id: 'mac-1',
    name: 'Mac mini',
    kind: 'local',
    online: true,
    capabilities: { runnerProtocolVersion: protocol, runnerReleaseVersion: release },
  });
  const runnerCheck = (report) => report.checks.find((c) => c.id === 'runner-current:Mac mini');

  const chasing = evaluateHealth({
    ...baseInput,
    machines: [machine(7, '0.1.1459')],
    runnerFloor: { protocol: 8, latestRelease: '0.1.1462', latestPublishedAt: minutesAgo(10) },
  });
  assert.equal(runnerCheck(chasing)?.ok, true);
  assert.equal(runnerCheck(chasing)?.pending, true);
  assert.match(runnerCheck(chasing)?.detail ?? '', /PENDING/);

  const noNewerRelease = evaluateHealth({
    ...baseInput,
    machines: [machine(7, '0.1.1462')],
    runnerFloor: { protocol: 8, latestRelease: '0.1.1462', latestPublishedAt: minutesAgo(10) },
  });
  assert.equal(runnerCheck(noNewerRelease)?.ok, false);
  assert.match(
    runnerCheck(noNewerRelease)?.detail ?? '',
    /published runner release 0\.1\.1462 does not reach floor protocol 8/,
  );
});

test('health names runners that cannot self-update and releases that rolled back', () => {
  const now = Date.parse('2026-12-19T14:00:00Z');
  const baseInput = {
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: { offeredToolCount: 1, coreToolsPresent: true, missingCoreTools: [] },
        machines: [],
      },
    },
    deployAlignment: { ok: true, checks: [], errors: [] },
    now,
  };
  const machineWith = (runnerAutoUpdate) => ({
    id: 'mac-1',
    name: 'Mac mini',
    kind: 'local',
    online: true,
    capabilities: {
      runnerProtocolVersion: 9,
      runnerReleaseVersion: '0.1.1525',
      runnerAutoUpdate,
    },
  });
  const floor = {
    protocol: 9,
    latestRelease: '0.1.1525',
    latestPublishedAt: new Date(now - 60_000).toISOString(),
  };
  const selfUpdateCheck = (report) =>
    report.checks.find((c) => c.id === 'runner-self-update:Mac mini');

  const unsupported = evaluateHealth({
    ...baseInput,
    machines: [machineWith({ supported: false, state: 'unsupported', reason: 'docker' })],
    runnerFloor: floor,
  });
  assert.equal(selfUpdateCheck(unsupported)?.ok, false);
  assert.match(selfUpdateCheck(unsupported)?.detail ?? '', /state=unsupported/);
  assert.match(selfUpdateCheck(unsupported)?.detail ?? '', /reason=docker/);
  assert.match(unsupported.errors.join('\n'), /cannot self-update/);

  const rolledBack = evaluateHealth({
    ...baseInput,
    machines: [
      machineWith({
        supported: true,
        state: 'rolled-back',
        reason: 'smoke-failed',
        failedVersion: '0.1.1418',
        restoredVersion: '0.1.1417',
      }),
    ],
    runnerFloor: floor,
  });
  assert.equal(selfUpdateCheck(rolledBack)?.ok, false);
  assert.match(selfUpdateCheck(rolledBack)?.detail ?? '', /failedVersion=0\.1\.1418/);
  assert.match(selfUpdateCheck(rolledBack)?.detail ?? '', /restoredVersion=0\.1\.1417/);

  const idle = evaluateHealth({
    ...baseInput,
    machines: [machineWith({ supported: true, state: 'idle' })],
    runnerFloor: floor,
  });
  assert.equal(selfUpdateCheck(idle)?.ok, true);
});

test('parseArgs and createTargetClient reject retired --target prod and --wait-deploy', async () => {
  assert.throws(() => parseArgs(['health', '--target', 'prod']), /--target prod.*retired/i);
  assert.throws(
    () => parseArgs(['api', '--target', 'prod', 'GET', '/api/user/me']),
    /--target prod.*retired/i,
  );
  assert.throws(
    () => parseArgs(['health', '--wait-deploy', '--expect-sha', 'abc1234']),
    /Unknown option: --wait-deploy/,
  );
  await assert.rejects(
    () => createTargetClient({ target: 'prod', command: 'health' }),
    /--target prod.*retired/i,
  );
});
