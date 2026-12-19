import { hostname } from 'node:os';
import { machineEnrollResponseSchema } from '@cairn/shared';
import { type HostIdentitySources, probeHostIdentity } from '@cairn/shared/host-identity';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  machine as machineTable,
  mcpConnector,
  oarSessionFollowup,
  project as projectTable,
  session,
  skillState,
} from '../src/db/schema.js';
import { seedLocalMachine } from '../src/services/machines/machines.js';
import {
  bootServer,
  insertMachine,
  issueApiKey,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

const HOST_KEY_A = 'a'.repeat(64);
const HOST_KEY_B = 'b'.repeat(64);

function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown; peer?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(
      path,
      {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      },
      opts.peer === undefined ? undefined : { incoming: { socket: { remoteAddress: opts.peer } } },
    ),
  );
}

interface Enrolled {
  machineId: string;
  token: string;
}

async function enroll(
  s: TestServer,
  key: string,
  name: string,
  hostKey?: string,
): Promise<Enrolled> {
  const res = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({
      teamId: s.team.id,
      name,
      cliVersion: '0.1.0',
      ...(hostKey !== undefined ? { hostKey } : {}),
    }),
  });
  expect(res.status).toBe(200);
  return machineEnrollResponseSchema.parse(await res.json());
}

/** The desktop path: enroll/start names the host, the owner approves, the host
 * gets a machine.json. Nothing here carries an api key, so only the hostKey can
 * tie this enrollment to the machine the host already had. */
async function enrollThroughOwner(
  s: TestServer,
  name: string,
  hostKey?: string,
  opts: {
    peer?: string;
    legacyHostKeys?: readonly string[];
    retireToken?: string;
  } = {},
): Promise<Enrolled> {
  const start = await call(s.app, 'POST', '/api/machine/enroll/start', {
    body: {
      name,
      ...(hostKey !== undefined ? { hostKey } : {}),
      ...(opts.legacyHostKeys !== undefined && opts.legacyHostKeys.length > 0
        ? { legacyHostKeys: [...opts.legacyHostKeys] }
        : {}),
    },
    ...(opts.peer !== undefined ? { peer: opts.peer } : {}),
  });
  expect(start.status).toBe(200);
  const { enrollId } = (await start.json()) as { enrollId: string };
  const confirmed = await call(s.app, 'POST', '/api/machine/enroll/confirm', {
    body: {
      enrollId,
      ...(opts.retireToken !== undefined ? { retireToken: opts.retireToken } : {}),
    },
  });
  expect(confirmed.status).toBe(200);
  const { machine } = (await confirmed.json()) as { machine: Enrolled };
  return machine;
}

function machineRow(s: TestServer, machineId: string) {
  return s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
}

function machineRows(s: TestServer) {
  return s.db.select().from(machineTable).where(eq(machineTable.teamId, s.team.id)).all();
}

async function world() {
  const s = bootServer({ claimHoldMs: 200 });
  const keyA = await issueApiKey(s);
  const keyB = await issueApiKey(s);
  const a = await enroll(s, keyA, 'host-a', HOST_KEY_A);
  const b = await enroll(s, keyB, 'host-b', HOST_KEY_B);
  s.db.update(machineTable).set({ online: true }).where(eq(machineTable.teamId, s.team.id)).run();
  seedTaskModel(s, { provider: 'stub-gw', modelId: 'stub-model' });
  return { s, keyA, keyB, a, b };
}

describe('a host that re-registers keeps its machine identity', () => {
  test('presence backfills an empty hostKey on its own row and never steals one', async () => {
    const w = await world();
    try {
      const legacy = await enroll(w.s, await issueApiKey(w.s), 'host-c');
      expect(machineRow(w.s, legacy.machineId)?.hostKey).toBeNull();

      const backfill = await call(w.s.app, 'POST', '/api/machine/presence', {
        cred: legacy.token,
        body: { hostKey: HOST_KEY_A },
      });
      expect(backfill.status).toBe(200);
      expect(machineRow(w.s, legacy.machineId)?.hostKey).toBeNull();

      const own = await call(w.s.app, 'POST', '/api/machine/presence', {
        cred: legacy.token,
        body: { hostKey: 'c'.repeat(64) },
      });
      expect(own.status).toBe(200);
      expect(machineRow(w.s, legacy.machineId)?.hostKey).toBe('c'.repeat(64));
    } finally {
      w.s.dispose();
    }
  });

  test('a host that lost machine.json re-enrolls into the same row through its backfilled hostKey', async () => {
    const w = await world();
    try {
      const legacy = await enroll(w.s, await issueApiKey(w.s), 'host-d');
      await call(w.s.app, 'POST', '/api/machine/presence', {
        cred: legacy.token,
        body: { hostKey: 'd'.repeat(64) },
      });
      const again = await enrollThroughOwner(w.s, 'host-d', 'd'.repeat(64));
      expect(again.machineId).toBe(legacy.machineId);
    } finally {
      w.s.dispose();
    }
  });
});

describe('adoption guards', () => {
  test('an api key cannot adopt a local row through hostKey under any name', async () => {
    const w = await world();
    try {
      seedLocalMachine(w.s.db, w.s.team.id);
      const local = machineRows(w.s).find((m) => m.kind === 'local')!;
      w.s.db
        .update(machineTable)
        .set({ hostKey: 'e'.repeat(64) })
        .where(eq(machineTable.id, local.id))
        .run();

      const res = await call(w.s.app, 'POST', '/api/machine/enroll', {
        cred: w.keyA,
        body: readyMachine({
          teamId: w.s.team.id,
          name: 'definitely-not-local',
          hostKey: 'e'.repeat(64),
        }),
      });
      expect(res.status).toBe(403);
      expect(machineRow(w.s, local.id)?.apiKeyId).toBeNull();
    } finally {
      w.s.dispose();
    }
  });

  test('the api-key path enrolls a Runner named like the server host under a distinct name', async () => {
    const w = await world();
    try {
      const res = await call(w.s.app, 'POST', '/api/machine/enroll', {
        cred: w.keyA,
        body: readyMachine({
          teamId: w.s.team.id,
          name: hostname(),
          hostKey: HOST_KEY_A,
        }),
      });
      expect(res.status).toBe(200);
      expect(machineRow(w.s, w.a.machineId)?.kind).toBe('remote');
      expect(machineRow(w.s, w.a.machineId)?.name).toBe(`${hostname()} runner`);
    } finally {
      w.s.dispose();
    }
  });

  test('a browser-confirm adoption clears a previously bound apiKeyId', async () => {
    const w = await world();
    try {
      expect(machineRow(w.s, w.a.machineId)?.apiKeyId).not.toBeNull();
      const restart = await enrollThroughOwner(w.s, 'host-a', HOST_KEY_A);
      expect(restart.machineId).toBe(w.a.machineId);
      expect(machineRow(w.s, w.a.machineId)?.apiKeyId).toBeNull();
    } finally {
      w.s.dispose();
    }
  });
});

describe('the server host name is not an enrollment credential', () => {
  const HOST_KEY_LOCAL = 'f'.repeat(64);

  async function enrollLocal(
    s: TestServer,
    hostKey: string,
  ): Promise<{ machineId: string; token: string }> {
    const enrolled = await enrollThroughOwner(s, hostname(), hostKey, { peer: '127.0.0.1' });
    expect(machineRow(s, enrolled.machineId)?.kind).toBe('local');
    return enrolled;
  }

  test('a remote enrollment carrying the local runner host key is refused at start', async () => {
    const w = await world();
    try {
      seedLocalMachine(w.s.db, w.s.team.id);
      const local = await enrollLocal(w.s, HOST_KEY_LOCAL);
      const tokenHashBefore = machineRow(w.s, local.machineId)?.tokenHash;

      const start = await call(w.s.app, 'POST', '/api/machine/enroll/start', {
        body: { name: 'not-the-host', hostKey: HOST_KEY_LOCAL },
      });
      expect(start.status).toBe(409);
      expect(machineRow(w.s, local.machineId)?.tokenHash).toBe(tokenHashBefore);
    } finally {
      w.s.dispose();
    }
  });

  test('an enrollment opened before the local row was keyed cannot claim it afterwards', async () => {
    const w = await world();
    try {
      seedLocalMachine(w.s.db, w.s.team.id);
      const early = await call(w.s.app, 'POST', '/api/machine/enroll/start', {
        body: { name: hostname() },
        peer: '127.0.0.1',
      });
      expect(early.status).toBe(200);
      const { enrollId } = (await early.json()) as { enrollId: string };

      const local = await enrollLocal(w.s, HOST_KEY_LOCAL);
      const tokenHashBefore = machineRow(w.s, local.machineId)?.tokenHash;

      const confirmed = await call(w.s.app, 'POST', '/api/machine/enroll/confirm', {
        body: { enrollId },
      });
      expect(confirmed.status).toBe(403);
      expect(machineRow(w.s, local.machineId)?.tokenHash).toBe(tokenHashBefore);
    } finally {
      w.s.dispose();
    }
  });

  test('a loopback claim carrying the local host key cannot rename the local row', async () => {
    const w = await world();
    try {
      seedLocalMachine(w.s.db, w.s.team.id);
      const local = await enrollLocal(w.s, HOST_KEY_LOCAL);
      const again = await enrollThroughOwner(w.s, 'renamed-host', HOST_KEY_LOCAL, {
        peer: '127.0.0.1',
      });
      expect(again.machineId).toBe(local.machineId);
      expect(machineRow(w.s, local.machineId)?.name).toBe(hostname());
      expect(machineRows(w.s).filter((m) => m.kind === 'local')).toHaveLength(1);
    } finally {
      w.s.dispose();
    }
  });
});

describe('one computer keeps one identity across runner homes and X.local / X names', () => {
  function macSources(uuid: string): HostIdentitySources {
    return {
      platform: 'darwin',
      readFile: () => null,
      run: () => `"IOPlatformUUID" = "${uuid}"`,
    };
  }

  function alternateLocalName(host: string): string {
    return host.toLowerCase().endsWith('.local')
      ? host.slice(0, -'.local'.length)
      : `${host}.local`;
  }

  test('desktop runner and browser enrollment on the same computer with different homes and X.local / X names keep one row', async () => {
    const s = bootServer({ claimHoldMs: 200 });
    try {
      seedLocalMachine(s.db, s.team.id);
      const sources = macSources('11111111-2222-3333-4444-555555555555');
      const desktopIdentity = probeHostIdentity(
        '/Users/owner/Library/Application Support/Cairn/runner',
        sources,
      )!;
      const cliIdentity = probeHostIdentity('/Users/owner/.cairn', sources)!;
      expect(desktopIdentity.hostKey).toBe(cliIdentity.hostKey);
      expect(desktopIdentity.legacyHostKey).not.toBe(cliIdentity.legacyHostKey);

      const desktop = await enrollThroughOwner(s, hostname(), desktopIdentity.hostKey, {
        peer: '127.0.0.1',
      });
      const browser = await enrollThroughOwner(
        s,
        alternateLocalName(hostname()),
        cliIdentity.hostKey,
        { peer: '127.0.0.1' },
      );

      expect(browser.machineId).toBe(desktop.machineId);
      expect(machineRows(s)).toHaveLength(1);
      expect(machineRow(s, desktop.machineId)?.kind).toBe('local');
      expect(machineRow(s, desktop.machineId)?.name).toBe(hostname());
    } finally {
      s.dispose();
    }
  });

  test('a remote Mac registered as X.local and X from two runner homes keeps one row', async () => {
    const s = bootServer({ claimHoldMs: 200 });
    try {
      const sources = macSources('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
      const firstId = probeHostIdentity(
        '/Users/owner/Library/Application Support/Cairn/runner',
        sources,
      )!;
      const secondId = probeHostIdentity('/Users/owner/.cairn', sources)!;

      const first = await enrollThroughOwner(s, 'studio-mac.local', firstId.hostKey);
      const second = await enrollThroughOwner(s, 'studio-mac', secondId.hostKey);

      expect(second.machineId).toBe(first.machineId);
      expect(machineRows(s)).toHaveLength(1);
    } finally {
      s.dispose();
    }
  });

  test('spoofed self-reported hostname, computerName and hardware never merge an offline row', async () => {
    const s = bootServer({ claimHoldMs: 200 });
    try {
      const hardware = {
        cpuCores: 12,
        memoryTotalMb: 32_768,
        memoryAvailableMb: 12_000,
        loadAvg1: 1.25,
        diskFreeMb: 200_000,
      };
      const victim = insertMachine(s, {
        name: 'studio-mac',
        capabilities: {
          hostname: 'studio-mac.local',
          computerName: 'Studio Mac',
          hardware,
          mcpServers: [],
          skills: [],
        },
      });
      s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, victim)).run();
      const attacker = await enrollThroughOwner(s, 'studio-mac.local', HOST_KEY_A);

      const res = await call(s.app, 'POST', '/api/machine/presence', {
        cred: attacker.token,
        body: {
          hostKey: HOST_KEY_A,
          claudeCode: { installed: true, hostname: 'studio-mac.local', models: [] },
          capabilities: {
            hostname: 'studio-mac.local',
            computerName: 'Studio Mac',
            hardware,
            mcpServers: [],
            skills: [],
          },
        },
      });
      expect(res.status).toBe(200);
      expect(machineRow(s, victim)).toBeDefined();
      expect(machineRows(s)).toHaveLength(2);
    } finally {
      s.dispose();
    }
  });

  test('an unverifiable stale row stays in the list until the owner deletes it', async () => {
    const s = bootServer({ claimHoldMs: 200 });
    try {
      const survivor = await enrollThroughOwner(s, 'studio-mac.local', HOST_KEY_A);
      const stale = insertMachine(s, { name: 'studio-mac' });
      s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, stale)).run();

      const presence = await call(s.app, 'POST', '/api/machine/presence', {
        cred: survivor.token,
        body: { hostKey: HOST_KEY_A },
      });
      expect(presence.status).toBe(200);
      expect(machineRow(s, stale)).toBeDefined();

      const del = await call(s.app, 'DELETE', `/api/machines/${stale}`);
      expect(del.status).toBe(204);
      expect(machineRow(s, stale)).toBeUndefined();
      expect(machineRows(s)).toHaveLength(1);
    } finally {
      s.dispose();
    }
  });

  test('proxied loopback requests cannot claim or promote the local row', async () => {
    const s = bootServer({ claimHoldMs: 200 });
    try {
      seedLocalMachine(s.db, s.team.id);
      const remote = await enrollThroughOwner(s, 'remote-mac', HOST_KEY_A);

      const proxyHeaders: Record<string, string>[] = [
        { 'x-forwarded-for': '100.64.0.9' },
        { 'x-forwarded-proto': 'https' },
        { 'x-forwarded-host': 'server.tailnet.ts.net' },
        { 'tailscale-user-login': 'owner@example.com' },
      ];
      for (const headers of proxyHeaders) {
        const claimUnclaimed = await call(s.app, 'POST', '/api/machine/enroll/start', {
          body: { name: hostname(), hostKey: HOST_KEY_B },
          peer: '127.0.0.1',
          headers,
        });
        expect(claimUnclaimed.status).toBe(409);

        const promoteRemote = await call(s.app, 'POST', '/api/machine/enroll/start', {
          body: { name: hostname(), hostKey: HOST_KEY_A },
          peer: '127.0.0.1',
          headers,
        });
        expect(promoteRemote.status).toBe(409);
      }

      expect(machineRow(s, remote.machineId)?.kind).toBe('remote');
    } finally {
      s.dispose();
    }
  });

  test('merging a reinstalled machine via retireToken migrates historical session, followup, and machineIds references', async () => {
    const s = bootServer({ claimHoldMs: 200 });
    try {
      const m1 = await enrollThroughOwner(s, 'reinstall-mac', HOST_KEY_A);
      const now = Date.now();
      s.db
        .insert(session)
        .values({
          id: 'sess-on-m1',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          machineId: m1.machineId,
          status: 'completed',
          epochCursors: {},
          createdAt: now - 10_000,
          updatedAt: now - 5_000,
        })
        .run();
      s.db
        .insert(oarSessionFollowup)
        .values({
          id: 'fu-on-m1',
          sessionId: 'sess-on-m1',
          teamId: s.team.id,
          machineId: m1.machineId,
          clientMessageId: 'cm-merge-1',
          text: 'queued followup',
          state: 'queued_offline',
          createdAt: now - 2_000,
          updatedAt: now - 2_000,
        })
        .run();
      s.db
        .insert(skillState)
        .values({
          skillId: 'skill-on-m1',
          enabled: true,
          machineIds: [m1.machineId],
          trackedSince: now,
        })
        .run();

      const m2 = await enrollThroughOwner(s, 'reinstall-mac', HOST_KEY_B, {
        retireToken: m1.token,
      });

      expect(machineRow(s, m1.machineId)).toBeUndefined();
      expect(s.db.select().from(session).where(eq(session.id, 'sess-on-m1')).get()?.machineId).toBe(
        m2.machineId,
      );
      expect(
        s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.id, 'fu-on-m1')).get()
          ?.machineId,
      ).toBe(m2.machineId);
      expect(
        s.db.select().from(skillState).where(eq(skillState.skillId, 'skill-on-m1')).get()
          ?.machineIds,
      ).toEqual([m2.machineId]);
    } finally {
      s.dispose();
    }
  });

  test('migrates project.localMachineId and stdio mcpConnector.machineAvailability when merging a duplicate machine row', async () => {
    const s = bootServer({ claimHoldMs: 200 });
    try {
      const now = Date.now();
      const first = await enrollThroughOwner(s, 'reinstall-mac', HOST_KEY_A);
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: now - 60_000 })
        .where(eq(machineTable.id, first.machineId))
        .run();

      s.db
        .insert(projectTable)
        .values({
          id: 'proj-merge-local',
          teamId: s.team.id,
          name: 'Local Merge Project',
          repoKind: 'local',
          localPath: '/tmp/local-merge',
          localMachineId: first.machineId,
        })
        .run();

      s.db
        .insert(mcpConnector)
        .values({
          id: 'mcp-merge-pin',
          teamId: s.team.id,
          slug: 'merge-pin',
          label: 'Merge Pin',
          transport: 'stdio',
          command: 'npx',
          args: [],
          authKind: 'none',
          headerNames: [],
          status: 'connected',
          machineAvailability: { [first.machineId]: { available: true, checkedAt: now } },
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const second = await enrollThroughOwner(s, 'reinstall-mac', HOST_KEY_B, {
        retireToken: first.token,
      });
      expect(second.machineId).not.toBe(first.machineId);
      expect(machineRow(s, first.machineId)).toBeUndefined();

      expect(
        s.db.select().from(projectTable).where(eq(projectTable.id, 'proj-merge-local')).get()
          ?.localMachineId,
      ).toBe(second.machineId);
      expect(
        s.db.select().from(mcpConnector).where(eq(mcpConnector.id, 'mcp-merge-pin')).get()
          ?.machineAvailability,
      ).toEqual({ [second.machineId]: { available: true, checkedAt: now } });
    } finally {
      s.dispose();
    }
  });
});
