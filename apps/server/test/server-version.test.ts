import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HOST_UPDATE_REQUEST_FILE,
  HOST_UPDATE_STATUS_FILE,
  type HostUpdateStatus,
  RUNNER_PROTOCOL_VERSION,
  serverUpdateResponseSchema,
  serverVersionResponseSchema,
  serverVersionV2ResponseSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  chief,
  chiefMessage,
  chiefThread,
  computerCall,
  coordinatorInput,
} from '../src/db/schema.js';
import {
  buildServerVersionResponse,
  isServerBusy,
  maybeRetriggerIdleHostUpdate,
  readHostUpdateState,
  readServerVersionInfo,
  requestHostUpdate,
} from '../src/services/system/server-version.js';
import { bootServer, issueApiKey, redeemTestPairing, req, type TestServer } from './helpers.js';

const TOKEN = 'cairn-remote-version-test-token-0123456789';
const authHeaders = { authorization: `Bearer ${TOKEN}` };

const cleanupDirs: string[] = [];
const servers: TestServer[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const s of servers.splice(0)) s.dispose();
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function reqWith(
  s: TestServer,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

function writeStatus(homeDir: string, status: HostUpdateStatus): void {
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, HOST_UPDATE_STATUS_FILE), `${JSON.stringify(status)}\n`, {
    mode: 0o600,
  });
}

describe('GET /api/server/version and requestHostUpdate', () => {
  test('requires auth when token auth is enabled and allows owner and paired device', async () => {
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');
    vi.stubEnv('CAIRN_SERVER_COMMIT', 'abc1234');
    const s = bootServer({ authToken: TOKEN });
    servers.push(s);

    expect((await req(s.app, 'GET', '/api/server/version')).status).toBe(401);

    const ownerRes = await reqWith(s, 'GET', '/api/server/version', authHeaders);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get('cache-control')).toBe('private, no-cache');
    const etag = ownerRes.headers.get('etag');
    expect(etag).toMatch(/^W\/"[a-f0-9]+"$/);
    const notModified = await reqWith(s, 'GET', '/api/server/version', {
      ...authHeaders,
      'if-none-match': etag ?? '',
    });
    expect(notModified.status).toBe(304);
    const parsed = serverVersionResponseSchema.parse(await ownerRes.json());
    expect(parsed.version).toBe('0.1.720');
    expect(parsed.commit).toBe('abc1234');
    expect(parsed.busy).toBe(false);
    expect(parsed.updater.supported).toBe(false);
    expect(parsed.updater.state).toBe('unsupported');
    expect(parsed.updater.reason).toBe('no-updater');

    const issued = await reqWith(s, 'POST', '/api/remote/pairing', authHeaders);
    const { code } = (await issued.json()) as { code: string };
    const paired = await redeemTestPairing(s.app, code, 'macbook');
    const { token } = (await paired.json()) as { token: string };
    const deviceRes = await reqWith(s, 'GET', '/api/server/version', {
      authorization: `Bearer ${token}`,
    });
    expect(deviceRes.status).toBe(200);
  });

  test('reports busy true when a chief turn is active', async () => {
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');
    const s = bootServer({ authToken: null });
    servers.push(s);

    const idleBody = serverVersionResponseSchema.parse(
      await (await req(s.app, 'GET', '/api/server/version')).json(),
    );
    expect(idleBody.busy).toBe(false);

    const now = Date.now();
    s.db
      .insert(chief)
      .values({ id: 'chief-busy', userId: s.user.id, teamId: s.team.id, createdAt: now })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-busy',
        chiefId: 'chief-busy',
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Busy thread',
        activeRun: { phase: 'chief' },
        createdAt: now,
        updatedAt: now,
        sessionId: 'thread-busy',
        sessionOpenedAt: now,
      })
      .run();

    const busyTurn = serverVersionResponseSchema.parse(
      await (await req(s.app, 'GET', '/api/server/version')).json(),
    );
    expect(busyTurn.busy).toBe(true);
  });

  test('reads live host-update-status.json and ignores stale in-progress status from dead PID', async () => {
    const homeDir = makeTestTempDir('cairn-ver-status-');
    cleanupDirs.push(homeDir);
    const s = bootServer({ authToken: null, homeDir });
    servers.push(s);

    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'desktop',
      supported: true,
      blocker: null,
      state: 'downloading',
      targetVersion: '0.1.721',
      percent: 45,
      reason: null,
      handledRequestId: 'req-1',
      updatedAt: Date.now(),
    });

    const liveRes = serverVersionResponseSchema.parse(
      await (await req(s.app, 'GET', '/api/server/version')).json(),
    );
    expect(liveRes.updater).toMatchObject({
      supported: true,
      state: 'downloading',
      targetVersion: '0.1.721',
      percent: 45,
      reason: null,
    });

    writeStatus(homeDir, {
      pid: 999_999,
      kind: 'desktop',
      supported: true,
      blocker: null,
      state: 'downloading',
      targetVersion: '0.1.721',
      percent: 45,
      reason: null,
      handledRequestId: 'req-1',
      updatedAt: Date.now() - 15 * 60_000,
    });

    const staleRes = serverVersionResponseSchema.parse(
      await (await req(s.app, 'GET', '/api/server/version')).json(),
    );
    expect(staleRes.updater.state).toBe('idle');
    expect(staleRes.updater.percent).toBeNull();
  });

  test('POST /api/server/update is retired and returns 404', async () => {
    const s = bootServer({ authToken: null });
    servers.push(s);
    expect((await req(s.app, 'POST', '/api/server/update', {})).status).toBe(404);
  });

  test('requestHostUpdate returns unsupported when no updater exists and writes 0600 request + triggers once when supported', async () => {
    const homeDir = makeTestTempDir('cairn-ver-trigger-');
    cleanupDirs.push(homeDir);
    const triggers: Array<{ id: string; requestedVersion: string | null }> = [];
    const s = bootServer({
      authToken: null,
      homeDir,
      hostUpdate: {
        trigger: async (request) => {
          triggers.push({ id: request.id, requestedVersion: request.requestedVersion });
        },
      },
    });
    servers.push(s);

    const hostUpdate = {
      trigger: async (request: { id: string; requestedVersion: string | null }) => {
        triggers.push({ id: request.id, requestedVersion: request.requestedVersion });
      },
    };
    const unsupported = serverUpdateResponseSchema.parse(
      await requestHostUpdate({ homeDir, targetVersion: '0.1.721', origin: 'manual', hostUpdate }),
    );
    expect(unsupported.accepted).toBe(false);
    expect(unsupported.updater.state).toBe('unsupported');
    expect(triggers).toHaveLength(0);

    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'desktop',
      supported: true,
      blocker: null,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: null,
      handledRequestId: null,
      updatedAt: Date.now(),
    });

    const accepted = serverUpdateResponseSchema.parse(
      await requestHostUpdate({ homeDir, targetVersion: '0.1.721', origin: 'manual', hostUpdate }),
    );
    expect(accepted.accepted).toBe(true);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.requestedVersion).toBe('0.1.721');

    const reqPath = join(homeDir, HOST_UPDATE_REQUEST_FILE);
    const mode = statSync(reqPath).mode & 0o777;
    expect(mode).toBe(0o600);
    const written = JSON.parse(readFileSync(reqPath, 'utf8')) as {
      id: string;
      requestedVersion: string | null;
    };
    expect(written.id).toBe(triggers[0]?.id);
    expect(written.requestedVersion).toBe('0.1.721');

    const duplicate = await requestHostUpdate({
      homeDir,
      targetVersion: '0.1.721',
      origin: 'manual',
      hostUpdate,
    });
    expect(duplicate.accepted).toBe(true);
    expect(triggers).toHaveLength(1);
  });

  test('detects launchd resident updater plist as supported when desktop status file is absent', async () => {
    const homeDir = makeTestTempDir('cairn-ver-launchd-');
    const plistPath = join(homeDir, 'app.cairn.updater.plist');
    cleanupDirs.push(homeDir);
    writeFileSync(plistPath, '<plist/>');
    chmodSync(plistPath, 0o600);

    vi.stubEnv('CAIRN_MANAGED_BY', 'launchd');
    vi.stubEnv('CAIRN_UPDATER_PLIST', plistPath);

    const triggers: string[] = [];
    const s = bootServer({
      authToken: null,
      homeDir,
      hostUpdate: {
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
    });
    servers.push(s);

    const version = serverVersionResponseSchema.parse(
      await (await req(s.app, 'GET', '/api/server/version')).json(),
    );
    expect(version.updater.supported).toBe(true);
    expect(version.updater.state).toBe('idle');

    const res = await requestHostUpdate({
      homeDir,
      targetVersion: '0.1.722',
      origin: 'manual',
      hostUpdate: {
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
    });
    expect(res.accepted).toBe(true);
    expect(triggers).toHaveLength(1);
  });

  test('keeps background-agent waiting-idle after one-shot updater exits and retriggers when server becomes idle', async () => {
    const homeDir = makeTestTempDir('cairn-ver-bg-idle-');
    const plistPath = join(homeDir, 'app.cairn.updater.plist');
    cleanupDirs.push(homeDir);
    writeFileSync(plistPath, '<plist/>');
    chmodSync(plistPath, 0o600);

    vi.stubEnv('CAIRN_MANAGED_BY', 'launchd');
    vi.stubEnv('CAIRN_UPDATER_PLIST', plistPath);

    const triggers: string[] = [];
    const s = bootServer({
      authToken: null,
      homeDir,
      hostUpdate: {
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
    });
    servers.push(s);

    const now = Date.now();
    s.db
      .insert(chief)
      .values({ id: 'chief-1', userId: s.user.id, teamId: s.team.id, createdAt: now })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-1',
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Busy',
        activeRun: { phase: 'chief' },
        createdAt: now,
        updatedAt: now,
        sessionId: 'thread-1',
        sessionOpenedAt: now,
      })
      .run();

    const first = await requestHostUpdate({
      homeDir,
      targetVersion: '0.1.722',
      origin: 'manual',
      hostUpdate: {
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
    });
    expect(first.accepted).toBe(true);
    expect(triggers).toHaveLength(1);
    const reqJson = JSON.parse(readFileSync(join(homeDir, HOST_UPDATE_REQUEST_FILE), 'utf8')) as {
      id: string;
    };

    writeStatus(homeDir, {
      pid: 999_999,
      kind: 'background-agent',
      supported: true,
      blocker: null,
      state: 'waiting-idle',
      targetVersion: '0.1.722',
      percent: 100,
      reason: null,
      handledRequestId: reqJson.id,
      updatedAt: now,
    });

    const versionWhileBusy = serverVersionResponseSchema.parse(
      await (await req(s.app, 'GET', '/api/server/version')).json(),
    );
    expect(versionWhileBusy.busy).toBe(true);
    expect(versionWhileBusy.updater.state).toBe('waiting-idle');

    const retriggerBusy = await maybeRetriggerIdleHostUpdate({
      db: s.db,
      homeDir,
      hostUpdate: {
        now: () => now + 60_000,
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
    });
    expect(retriggerBusy).toBe(false);
    expect(triggers).toHaveLength(1);

    s.db.delete(chiefThread).run();

    const retriggerIdle = await maybeRetriggerIdleHostUpdate({
      db: s.db,
      homeDir,
      hostUpdate: {
        now: () => now + 60_000,
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
    });
    expect(retriggerIdle).toBe(true);
    expect(triggers).toHaveLength(2);
  });

  test('reads version from app bundle Info.plist fallback', async () => {
    const appDir = makeTestTempDir('cairn-ver-plist-');
    cleanupDirs.push(appDir);
    const plistDir = join(appDir, 'Cairn.app', 'Contents');
    mkdirSync(join(plistDir, 'MacOS'), { recursive: true });
    writeFileSync(
      join(plistDir, 'Info.plist'),
      '<plist><dict><key>CFBundleShortVersionString</key><string>0.1.719</string></dict></plist>',
    );
    expect(
      readServerVersionInfo({
        env: {},
        execPath: join(plistDir, 'MacOS', 'Cairn'),
      }).version,
    ).toBe('0.1.719');
  });

  test('resolveBuildVersion uses env first, then exact desktop-v tag, and never falls back to stale tags', async () => {
    const { resolveBuildVersion } = (await import('../build-info-resolve.mjs')) as {
      resolveBuildVersion: (opts?: {
        env?: Record<string, string | undefined>;
        gitDescribeExact?: () => string;
      }) => string | null;
    };
    expect(
      resolveBuildVersion({
        env: { CAIRN_BUILD_VERSION: '0.1.731' },
        gitDescribeExact: () => 'desktop-v0.1.700',
      }),
    ).toBe('0.1.731');
    expect(
      resolveBuildVersion({
        env: {},
        gitDescribeExact: () => 'desktop-v0.1.730',
      }),
    ).toBe('0.1.730');
    expect(
      resolveBuildVersion({
        env: {},
        gitDescribeExact: () => {
          throw new Error('fatal: no tag exactly matches');
        },
      }),
    ).toBeNull();
  });

  test('preserves strict v1 GET /api/server/version while ?schema=2 returns latestRelease and rollbackNotice', async () => {
    const homeDir = makeTestTempDir('cairn-ver-schema2-');
    cleanupDirs.push(homeDir);
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');
    const now = Date.now();
    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'background-agent',
      supported: true,
      blocker: null,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: 'blocked',
      handledRequestId: 'req-rollback',
      updatedAt: now,
      rollback: {
        failedVersion: '0.1.721',
        restoredVersion: '0.1.720',
        reason: 'health check failed',
        at: now,
      },
    });

    const s = bootServer({
      authToken: null,
      homeDir,
      releaseWatcher: {
        checkNow: async () => '0.1.725',
        latestRelease: () => '0.1.725',
        stop: () => {},
      },
    });
    servers.push(s);

    const v1Raw = (await (await req(s.app, 'GET', '/api/server/version')).json()) as Record<
      string,
      unknown
    >;
    expect(serverVersionResponseSchema.parse(v1Raw)).toBeTruthy();
    expect('latestRelease' in v1Raw).toBe(false);
    expect('rollbackNotice' in v1Raw).toBe(false);

    const v2 = serverVersionV2ResponseSchema.parse(
      await (await req(s.app, 'GET', '/api/server/version?schema=2')).json(),
    );
    expect(v2.latestRelease).toBe('0.1.725');
    expect(v2.rollbackNotice).toMatchObject({
      failedVersion: '0.1.721',
      restoredVersion: '0.1.720',
    });
  });

  test('requestHostUpdate requires force=true to retry a rolled-back version', async () => {
    const homeDir = makeTestTempDir('cairn-ver-force-');
    cleanupDirs.push(homeDir);
    const plistPath = join(homeDir, 'app.cairn.updater.plist');
    writeFileSync(plistPath, '<plist/>');
    chmodSync(plistPath, 0o600);
    vi.stubEnv('CAIRN_MANAGED_BY', 'launchd');
    vi.stubEnv('CAIRN_UPDATER_PLIST', plistPath);
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');

    const now = Date.now();
    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'background-agent',
      supported: true,
      blocker: null,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: 'blocked',
      handledRequestId: 'req-1',
      updatedAt: now,
      rollback: {
        failedVersion: '0.1.721',
        restoredVersion: '0.1.720',
        reason: 'crashed',
        at: now,
      },
    });

    const triggers: Array<{ id: string; force?: boolean }> = [];
    const s = bootServer({
      authToken: null,
      homeDir,
      hostUpdate: {
        trigger: async (request) => {
          triggers.push({ id: request.id, force: request.force });
        },
      },
    });
    servers.push(s);

    const hostUpdate = {
      trigger: async (request: { id: string; force?: boolean }) => {
        triggers.push({ id: request.id, force: request.force });
      },
    };
    const blocked = serverUpdateResponseSchema.parse(
      await requestHostUpdate({ homeDir, targetVersion: '0.1.721', origin: 'manual', hostUpdate }),
    );
    expect(blocked.accepted).toBe(false);
    expect(triggers).toHaveLength(0);

    const forced = serverUpdateResponseSchema.parse(
      await requestHostUpdate({
        homeDir,
        targetVersion: '0.1.721',
        force: true,
        origin: 'manual',
        hostUpdate,
      }),
    );
    expect(forced.accepted).toBe(true);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.force).toBe(true);
  });

  test('POST /api/machine/presence returns update.targetVersion only for outdated auto-updatable runners', async () => {
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.725');
    const s = bootServer({
      authToken: null,
      releaseWatcher: {
        checkNow: async () => '0.1.726',
        latestRelease: () => '0.1.726',
        stop: () => {},
      },
    });
    servers.push(s);

    const apiKey = await issueApiKey(s);
    const enrollRes = await reqWith(
      s,
      'POST',
      '/api/machine/enroll',
      { authorization: `Bearer ${apiKey}` },
      {
        teamId: s.team.id,
        name: 'runner-box',
        cliVersion: '0.2.3',
      },
    );
    expect(enrollRes.status).toBe(200);
    const enrolled = (await enrollRes.json()) as { machineId: string; token: string };
    const mHeaders = { authorization: `Bearer ${enrolled.token}` };

    const outdatedPresence = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.720',
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(outdatedPresence.update).toEqual({ targetVersion: '0.1.726' });

    const currentPresence = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.726',
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(currentPresence.update).toBeUndefined();

    const readOnlyPresence = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.720',
          runnerAutoUpdate: { supported: false, state: 'unsupported', reason: 'homebrew' },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(readOnlyPresence.update).toBeUndefined();

    const rolledBackPresence = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.720',
          runnerAutoUpdate: {
            supported: true,
            state: 'rolled-back',
            reason: 'blocked',
            failedVersion: '0.1.726',
            restoredVersion: '0.1.720',
          },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(rolledBackPresence.update).toBeUndefined();

    const unknownReleasePresence = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(unknownReleasePresence.update).toEqual({ targetVersion: '0.1.726' });

    const unsupportedUnknownRelease = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerAutoUpdate: { supported: false, state: 'unsupported', reason: 'development' },
        },
      })
    ).json()) as { update?: { targetVersion: string; required?: boolean } };
    expect(unsupportedUnknownRelease.update).toBeUndefined();

    const protocolOutdatedPresence = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION - 1,
          runnerReleaseVersion: '0.1.720',
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
    ).json()) as { update?: { targetVersion: string; required?: boolean } };
    expect(protocolOutdatedPresence.update).toEqual({
      targetVersion: '0.1.726',
      required: true,
    });
  });

  test('isServerBusy covers pending coordinator inputs, active computer calls, and the 5m conversation quiet buffer', async () => {
    const s = bootServer({ authToken: null });
    servers.push(s);
    const now = 1_700_000_000_000;
    const oldAt = now - 10 * 60_000;

    expect(isServerBusy(s.db, now)).toBe(false);

    s.db
      .insert(chief)
      .values({ id: 'chief-q', userId: s.user.id, teamId: s.team.id, createdAt: oldAt })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-q',
        chiefId: 'chief-q',
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Quiet thread',
        activeRun: null,
        lastTurnAt: oldAt,
        createdAt: oldAt,
        updatedAt: oldAt,
        sessionId: 'thread-q',
        sessionOpenedAt: oldAt,
      })
      .run();
    expect(isServerBusy(s.db, now)).toBe(false);

    s.db
      .insert(coordinatorInput)
      .values({
        id: 'inp-1',
        threadId: 'thread-q',
        stepId: 'step-q1',
        kind: 'steer',
        ownerMessageIds: ['msg-1'],
        content: 'wait up',
        state: 'pending',
        createdAt: oldAt,
      })
      .run();
    expect(isServerBusy(s.db, now)).toBe(true);
    s.db.delete(coordinatorInput).run();
    expect(isServerBusy(s.db, now)).toBe(false);

    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-archived',
        chiefId: 'chief-q',
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Archived thread',
        activeRun: null,
        archivedAt: oldAt,
        lastTurnAt: oldAt,
        createdAt: oldAt,
        updatedAt: oldAt,
        sessionId: 'thread-archived',
        sessionOpenedAt: oldAt,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'inp-archived',
        threadId: 'thread-archived',
        stepId: 'step-arch-1',
        kind: 'steer',
        ownerMessageIds: ['msg-arch-1'],
        content: 'archived wait',
        state: 'pending',
        createdAt: oldAt,
      })
      .run();
    expect(isServerBusy(s.db, now)).toBe(false);
    s.db.delete(coordinatorInput).run();
    s.db.delete(chiefThread).where(eq(chiefThread.id, 'thread-archived')).run();

    const apiKey = await issueApiKey(s);
    const enrollRes = await reqWith(
      s,
      'POST',
      '/api/machine/enroll',
      { authorization: `Bearer ${apiKey}` },
      { teamId: s.team.id, name: 'runner-1', cliVersion: '0.2.3' },
    );
    expect(enrollRes.status).toBe(200);
    const { machineId } = (await enrollRes.json()) as { machineId: string };
    s.db
      .insert(computerCall)
      .values({
        id: 'cc-1',
        teamId: s.team.id,
        stepId: 'step-1',
        toolCallId: 'tc-1',
        machineId,
        tool: 'bash',
        replaySafe: true,
        params: {},
        state: 'running',
        deadlineAt: now + 60_000,
        createdAt: oldAt,
      })
      .run();
    expect(isServerBusy(s.db, now)).toBe(true);
    s.db.delete(computerCall).run();

    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-recent',
        threadId: 'thread-q',
        role: 'user',
        content: 'hello',
        createdAt: now - 120_000,
      })
      .run();
    expect(isServerBusy(s.db, now)).toBe(true);
    expect(isServerBusy(s.db, now + 5 * 60_000)).toBe(false);
  });

  test('requestHostUpdate accepts an automatic request an hour after the previous automatic apply and lets a manual click upgrade a waiting one', async () => {
    const homeDir = makeTestTempDir('cairn-ver-auto-manual-');
    cleanupDirs.push(homeDir);
    const plistPath = join(homeDir, 'app.cairn.updater.plist');
    writeFileSync(plistPath, '<plist/>');
    chmodSync(plistPath, 0o600);
    vi.stubEnv('CAIRN_MANAGED_BY', 'launchd');
    vi.stubEnv('CAIRN_UPDATER_PLIST', plistPath);

    let now = 1_700_000_000_000;
    const triggers: Array<{ origin?: string; version: string | null }> = [];
    const trigger = async (request: { origin?: string; requestedVersion: string | null }) => {
      triggers.push({ origin: request.origin, version: request.requestedVersion });
    };

    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'desktop',
      supported: true,
      blocker: null,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: null,
      handledRequestId: null,
      updatedAt: now,
      lastAutoAppliedAt: now - 60 * 60_000,
    });

    const autoAllowed = await requestHostUpdate({
      homeDir,
      targetVersion: '0.1.731',
      origin: 'auto',
      hostUpdate: { trigger, now: () => now },
    });
    expect(autoAllowed.accepted).toBe(true);
    expect(triggers).toEqual([{ origin: 'auto', version: '0.1.731' }]);

    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'desktop',
      supported: true,
      blocker: null,
      state: 'waiting-idle',
      targetVersion: '0.1.731',
      percent: 100,
      reason: null,
      handledRequestId: 'auto-1',
      updatedAt: now,
    });

    now += 5_000;
    const upgraded = await requestHostUpdate({
      homeDir,
      targetVersion: '0.1.731',
      origin: 'manual',
      hostUpdate: { trigger, now: () => now },
    });
    expect(upgraded.accepted).toBe(true);
    expect(triggers).toEqual([
      { origin: 'auto', version: '0.1.731' },
      { origin: 'manual', version: '0.1.731' },
    ]);
    const persisted = JSON.parse(readFileSync(join(homeDir, HOST_UPDATE_REQUEST_FILE), 'utf8')) as {
      origin?: string;
    };
    expect(persisted.origin).toBe('manual');
  });

  test('readHostUpdateState returns updater and rollbackNotice from a single read while preserving v1 vs v2 schema parity and conditional ETag transitions', async () => {
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.732');
    vi.stubEnv('CAIRN_SERVER_COMMIT', 'def5678');
    const homeDir = makeTestTempDir('cairn-version-f7-');
    cleanupDirs.push(homeDir);
    const s = bootServer({ authToken: null, homeDir });
    servers.push(s);

    const now = Date.now();
    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'desktop',
      supported: true,
      blocker: null,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: null,
      handledRequestId: null,
      updatedAt: now,
      rollback: {
        failedVersion: '0.1.733',
        restoredVersion: '0.1.732',
        reason: 'healthcheck_failed',
        at: now - 1_000,
      },
    });

    const state = readHostUpdateState(homeDir, process.env, now);
    expect(state.updater.supported).toBe(true);
    expect(state.updater.state).toBe('idle');
    expect(state.rollbackNotice?.failedVersion).toBe('0.1.733');

    const v1Body = buildServerVersionResponse({
      db: s.db,
      homeDir,
      now,
      schemaVersion: 1,
      latestRelease: '0.1.734',
    });
    expect('latestRelease' in v1Body).toBe(false);
    expect('rollbackNotice' in v1Body).toBe(false);

    const v2Body = buildServerVersionResponse({
      db: s.db,
      homeDir,
      now,
      schemaVersion: 2,
      latestRelease: '0.1.734',
    });
    expect(serverVersionV2ResponseSchema.parse(v2Body).rollbackNotice?.failedVersion).toBe(
      '0.1.733',
    );

    const resV1 = await req(s.app, 'GET', '/api/server/version');
    const resV2 = await req(s.app, 'GET', '/api/server/version?schema=2');
    const etagV1 = resV1.headers.get('etag');
    const etagV2 = resV2.headers.get('etag');
    expect(etagV1).toMatch(/^W\/"[a-f0-9]+"$/);
    expect(etagV2).toMatch(/^W\/"[a-f0-9]+"$/);
    expect(etagV1).not.toBe(etagV2);

    const hitV2 = await s.app.request('/api/server/version?schema=2', {
      headers: { 'if-none-match': etagV2 ?? '' },
    });
    expect(hitV2.status).toBe(304);

    s.db
      .insert(chief)
      .values({ id: 'chief-etag', userId: s.user.id, teamId: s.team.id, createdAt: now })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-etag',
        chiefId: 'chief-etag',
        userId: s.user.id,
        teamId: s.team.id,
        title: 'ETag busy thread',
        activeRun: { phase: 'chief' },
        createdAt: now,
        updatedAt: now,
        sessionId: 'thread-etag',
        sessionOpenedAt: now,
      })
      .run();

    const afterBusy = await s.app.request('/api/server/version?schema=2', {
      headers: { 'if-none-match': etagV2 ?? '' },
    });
    expect(afterBusy.status).toBe(200);
    expect(afterBusy.headers.get('etag')).not.toBe(etagV2);
    expect(serverVersionV2ResponseSchema.parse(await afterBusy.json()).busy).toBe(true);
  });
});
