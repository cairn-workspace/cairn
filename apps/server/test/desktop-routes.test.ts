import { join } from 'node:path';
import { type MachineStreamEvent, type MachineTool, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { acceptMachineToolResult } from '../src/services/machine-tool-calls.js';
import { markPresence } from '../src/services/machines.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function boot(authToken?: string): TestServer {
  const s = bootServer(authToken ? { authToken } : {});
  servers.push(s);
  return s;
}

const OWNER_TOKEN = 'secret-owner-token';

function ownerPost(s: TestServer, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
}

describe('POST /api/machines/:id/desktop/install & permission-settings', () => {
  test('enforces owner auth, 404 for unknown/other-team machine, 409 when offline, and 202 with WS dispatch + installing progress', async () => {
    const s = boot(OWNER_TOKEN);
    const machineId = insertMachine(s, {
      name: 'Ians-Mac-mini',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        desktop: {
          ready: false,
          reason: 'not-installed',
          install: { auto: true },
        },
      },
    });

    // Unauthenticated rejected
    const unauth = await s.app.request(`/api/machines/${machineId}/desktop/install`, {
      method: 'POST',
    });
    expect([401, 403]).toContain(unauth.status);

    // Unknown machine -> 404
    const missing = await ownerPost(s, '/api/machines/missing-id/desktop/install');
    expect(missing.status).toBe(404);

    // Other team machine -> 404
    s.db.insert(teamTable).values({ id: 'other-team', name: 'Other', createdAt: Date.now() }).run();
    s.db
      .insert(machineTable)
      .values({
        id: 'other-machine',
        teamId: 'other-team',
        name: 'other',
        online: true,
        tokenHash: hashCredential('tok-other'),
        capabilities: { mcpServers: [], skills: [] },
      })
      .run();
    const wrongTeam = await ownerPost(s, '/api/machines/other-machine/desktop/install');
    expect(wrongTeam.status).toBe(404);

    // Disconnected on machineHub -> 409
    const offline = await ownerPost(s, `/api/machines/${machineId}/desktop/install`);
    expect(offline.status).toBe(409);

    // Connected on machineHub -> 202 + machine.desktop.install frame + optimistic installing state
    const frames: MachineStreamEvent[] = [];
    const unsub = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      frames.push(ev);
    });
    try {
      const installRes = await ownerPost(s, `/api/machines/${machineId}/desktop/install`);
      expect(installRes.status).toBe(202);
      expect(await installRes.json()).toEqual({ ok: true });
      expect(frames.some((f) => f.type === 'machine.desktop.install')).toBe(true);

      const midRow = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
      expect(midRow?.capabilities?.desktop).toEqual({
        ready: false,
        reason: 'installing',
      });

      // Runner reports needs-permission via presence, then owner opens permission-settings
      markPresence(
        {
          db: s.db,
          box: s.secretBox,
          hub: s.hub,
          machineHub: s.machineHub,
          user: s.user,
          reposDir: s.reposDir,
          attachmentsDir: s.attachmentsDir,
          skillsDir: s.skillsDir,
        },
        machineId,
        {
          capabilities: {
            mcpServers: [],
            skills: [],
            osPlatform: 'darwin',
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            desktop: {
              ready: false,
              reason: 'needs-permission',
              detail: 'Missing macOS Screen Recording permission for CuaDriver.app',
              permissions: { accessibility: 'granted', screenRecording: 'denied' },
            },
          },
        },
      );

      const permRes = await ownerPost(s, `/api/machines/${machineId}/desktop/permission-settings`, {
        permission: 'screenRecording',
      });
      expect(permRes.status).toBe(202);
      expect(await permRes.json()).toEqual({ ok: true });
      expect(frames).toContainEqual({
        type: 'machine.desktop.permission_settings',
        permission: 'screenRecording',
      });

      // Also works with empty body
      const permDefaultRes = await ownerPost(
        s,
        `/api/machines/${machineId}/desktop/permission-settings`,
      );
      expect(permDefaultRes.status).toBe(202);
      expect(frames).toContainEqual({
        type: 'machine.desktop.permission_settings',
      });

      const startDriverRes = await ownerPost(s, `/api/machines/${machineId}/desktop/start-driver`);
      expect(startDriverRes.status).toBe(202);
      expect(frames).toContainEqual({
        type: 'machine.desktop.start_driver',
      });

      s.db
        .update(machineTable)
        .set({
          capabilities: {
            osPlatform: 'darwin',
            mcpServers: [],
            skills: [],
            desktop: { ready: false, reason: 'not-installed' },
          },
        })
        .where(eq(machineTable.id, machineId))
        .run();
      expect((await ownerPost(s, `/api/machines/${machineId}/desktop/start-driver`)).status).toBe(
        409,
      );

      s.db
        .update(machineTable)
        .set({
          capabilities: {
            osPlatform: 'linux',
            mcpServers: [],
            skills: [],
            desktop: { ready: true },
          },
        })
        .where(eq(machineTable.id, machineId))
        .run();
      expect((await ownerPost(s, `/api/machines/${machineId}/desktop/start-driver`)).status).toBe(
        409,
      );
    } finally {
      unsub();
    }
    expect((await ownerPost(s, `/api/machines/${machineId}/desktop/start-driver`)).status).toBe(
      409,
    );
  });

  test('accepts legacy protocol-6 presence with desktop.reason = no-vnc-server without 400', async () => {
    const s = boot();
    const machineToken = 'legacy-runner-token';
    const machineId = insertMachine(s, { name: 'tw-dev-old' });
    s.db
      .update(machineTable)
      .set({ tokenHash: hashCredential(machineToken) })
      .where(eq(machineTable.id, machineId))
      .run();

    const res = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'linux',
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          desktop: { ready: false, reason: 'no-vnc-server' },
        },
      }),
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(updated?.capabilities?.desktop).toEqual({
      ready: false,
      reason: 'not-installed',
    });
  });

  test('Coordinator routes cua-driver machine_* tools across tw-dev, Ians-Mac-mini, and xmonsMac-3574', async () => {
    const s = boot();
    const launchAppTool: MachineTool = {
      name: 'launch_app',
      description: 'Launch an app in the background via cua-driver.',
      inputSchema: {
        type: 'object',
        properties: { bundle_id: { type: 'string' }, name: { type: 'string' } },
      },
      ready: true,
    };
    const twDev = insertMachine(s, {
      name: 'tw-dev',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'linux',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        desktop: { ready: true },
        machineTools: [launchAppTool],
      },
    });
    const macMini = insertMachine(s, {
      name: 'Ians-Mac-mini',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        desktop: {
          ready: true,
          permissions: { accessibility: 'granted', screenRecording: 'granted' },
        },
        machineTools: [launchAppTool],
      },
    });
    const macBook = insertMachine(s, {
      name: 'xmonsMac-3574',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        desktop: {
          ready: false,
          reason: 'needs-permission',
          detail: 'Missing macOS Accessibility permission for CuaDriver.app',
          permissions: { accessibility: 'denied', screenRecording: 'granted' },
        },
        machineTools: [
          {
            ...launchAppTool,
            ready: false,
            unavailableReason: 'Missing macOS Accessibility permission for CuaDriver.app',
          },
        ],
      },
    });

    const dispatched: Array<{ machineId: string; event: MachineStreamEvent }> = [];
    const connected = new Set([twDev, macMini, macBook]);
    const fakeHub = {
      isConnected: (id: string) => connected.has(id),
      connectionId: (id: string) => (connected.has(id) ? `conn-${id}` : undefined),
      onDisconnect: () => () => {},
      sendToMachine: (id: string, ev: MachineStreamEvent) => {
        if (!connected.has(id)) return false;
        dispatched.push({ machineId: id, event: ev });
        if (ev.type === 'machine.tool') {
          queueMicrotask(() => {
            acceptMachineToolResult(fakeHub, id, ev.requestId, {
              connectionId: `conn-${id}`,
              result: { ok: true, text: `launched on ${id}` },
            });
          });
        }
        return true;
      },
    };

    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store,
      machineHub: fakeHub,
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: 'coord-s112',
      attachmentsDir: s.attachmentsDir,
    });
    const machineLaunch = tools.find((t) => t.name === 'machine_launch_app');
    expect(machineLaunch).toBeDefined();

    await expect(
      machineLaunch?.invoke({ machine: 'Ians-Mac-mini', bundle_id: 'com.apple.TextEdit' }),
    ).resolves.toBe(`launched on ${macMini}`);
    await expect(machineLaunch?.invoke({ machine: 'tw-dev', name: 'gnote' })).resolves.toBe(
      `launched on ${twDev}`,
    );
    expect(dispatched[0]?.event).toMatchObject({
      type: 'machine.tool',
      tool: 'launch_app',
      args: { bundle_id: 'com.apple.TextEdit' },
    });
    expect(
      dispatched[0]?.event.type === 'machine.tool' ? dispatched[0].event.scopeKey : '',
    ).toMatch(/^desktop:/);

    await expect(
      machineLaunch?.invoke({ machine: 'xmonsMac-3574', bundle_id: 'com.apple.TextEdit' }),
    ).rejects.toThrow(/Missing macOS Accessibility permission/);
  });
});
