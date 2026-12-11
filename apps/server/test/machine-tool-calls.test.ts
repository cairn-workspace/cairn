import { randomUUID } from 'node:crypto';
import {
  type MachineCapabilities,
  type MachineStreamEvent,
  type MachineTool,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import {
  acceptMachineToolResult,
  callMachineTool,
  MachineToolRefusal,
  machineToolMounts,
} from '../src/services/machine-tool-calls.js';
import { bootServer, insertMachine, issueApiKey, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function boot(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

const navigate: MachineTool = {
  name: 'browser_navigate',
  description: 'Open a URL.',
  inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  ready: true,
};
const snapshot: MachineTool = {
  name: 'browser_snapshot',
  description: 'Read the page.',
  inputSchema: { type: 'object', properties: {} },
  ready: false,
  unavailableReason: 'Chrome is not installed on this computer',
};

function capabilities(
  machineTools: MachineTool[],
  protocol = RUNNER_PROTOCOL_VERSION,
): MachineCapabilities {
  return { mcpServers: [], skills: [], runnerProtocolVersion: protocol, machineTools };
}

function machineWithTools(s: TestServer, name: string, tools: MachineTool[]): string {
  const id = insertMachine(s, { name });
  s.db
    .update(machineTable)
    .set({ capabilities: capabilities(tools) })
    .where(eq(machineTable.id, id))
    .run();
  return id;
}

function fakeHub(connected: ReadonlySet<string>) {
  const events: Array<{ machineId: string; event: MachineStreamEvent }> = [];
  const disconnectListeners = new Set<(machineId: string) => void>();
  return {
    events,
    disconnectListeners,
    hub: {
      isConnected: (machineId: string) => connected.has(machineId),
      connectionId: (machineId: string) =>
        connected.has(machineId) ? `conn-${machineId}` : undefined,
      sendToMachine: (machineId: string, event: MachineStreamEvent) => {
        if (!connected.has(machineId)) return false;
        events.push({ machineId, event });
        return true;
      },
      onDisconnect: (listener: (machineId: string) => void) => {
        disconnectListeners.add(listener);
        return () => disconnectListeners.delete(listener);
      },
    },
  };
}

async function refusalOf(promise: Promise<unknown>): Promise<MachineToolRefusal> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MachineToolRefusal);
    return error as MachineToolRefusal;
  }
  throw new Error('expected the machine tool call to refuse');
}

describe('machineToolMounts', () => {
  test('unions tools by name and reports each machine readiness and reason', () => {
    const s = boot();
    const first = machineWithTools(s, 'first-mac', [navigate, snapshot]);
    const second = machineWithTools(s, 'second-mac', [
      navigate,
      { ...snapshot, ready: true, unavailableReason: undefined },
    ]);
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, second)).run();

    const mounts = machineToolMounts(s.db, s.team.id);
    expect(mounts.map((mount) => mount.tool.name).sort()).toEqual([
      'browser_navigate',
      'browser_snapshot',
    ]);
    expect(mounts.find((mount) => mount.tool.name === 'browser_navigate')?.machines).toEqual([
      { id: first, name: 'first-mac', online: true, ready: true },
      { id: second, name: 'second-mac', online: false, ready: true },
    ]);
    expect(mounts.find((mount) => mount.tool.name === 'browser_snapshot')?.machines).toEqual([
      {
        id: first,
        name: 'first-mac',
        online: true,
        ready: false,
        unavailableReason: 'Chrome is not installed on this computer',
      },
      { id: second, name: 'second-mac', online: false, ready: true },
    ]);
  });
});

describe('callMachineTool', () => {
  test('sends machine.tool to the named machine and resolves the accepted result text', async () => {
    const s = boot();
    const first = machineWithTools(s, 'a-first', [navigate]);
    const second = machineWithTools(s, 'z-second', [navigate]);
    const fake = fakeHub(new Set([first, second]));

    const pending = callMachineTool(
      { db: s.db, machineHub: fake.hub as never },
      {
        teamId: s.team.id,
        machine: 'z-second',
        tool: 'browser_navigate',
        args: { url: 'https://example.com' },
        scopeKey: 'browser:chief-u-team',
      },
    );
    expect(fake.events).toHaveLength(1);
    expect(fake.events[0]?.machineId).toBe(second);
    const event = fake.events[0]?.event;
    expect(event).toMatchObject({
      type: 'machine.tool',
      tool: 'browser_navigate',
      args: { url: 'https://example.com' },
      scopeKey: 'browser:chief-u-team',
    });
    if (event?.type !== 'machine.tool') throw new Error('missing machine.tool event');
    expect(
      acceptMachineToolResult(fake.hub as never, second, event.requestId, {
        connectionId: `conn-${second}`,
        result: { ok: true, text: 'opened example' },
      }),
    ).toBe(true);
    await expect(pending).resolves.toBe('opened example');
  });

  test('accepts an exact machine id and rejects results for the wrong machine or connection', async () => {
    const s = boot();
    const id = machineWithTools(s, 'runner-one', [navigate]);
    const fake = fakeHub(new Set([id]));
    const pending = callMachineTool(
      { db: s.db, machineHub: fake.hub as never },
      {
        teamId: s.team.id,
        machine: id,
        tool: 'browser_navigate',
        args: { url: 'https://example.com' },
        scopeKey: 'browser:scope',
      },
    );
    const event = fake.events[0]?.event;
    if (event?.type !== 'machine.tool') throw new Error('missing machine.tool event');
    expect(
      acceptMachineToolResult(fake.hub as never, 'machine-other', event.requestId, {
        connectionId: `conn-${id}`,
        result: { ok: true, text: 'wrong machine' },
      }),
    ).toBe(false);
    expect(
      acceptMachineToolResult(fake.hub as never, id, event.requestId, {
        connectionId: 'conn-other',
        result: { ok: true, text: 'wrong connection' },
      }),
    ).toBe(false);
    expect(
      acceptMachineToolResult(fake.hub as never, id, event.requestId, {
        connectionId: `conn-${id}`,
        result: { ok: true, text: 'right connection' },
      }),
    ).toBe(true);
    await expect(pending).resolves.toBe('right connection');
  });

  test('refuses unknown machines, offline machines, unlisted tools and unready tools with typed reasons', async () => {
    const s = boot();
    const online = machineWithTools(s, 'online-runner', [navigate, snapshot]);
    const offline = machineWithTools(s, 'offline-runner', [navigate]);
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, offline)).run();
    const fake = fakeHub(new Set([online, offline]));
    const deps = { db: s.db, machineHub: fake.hub as never };
    const base = {
      teamId: s.team.id,
      tool: 'browser_navigate',
      args: {},
      scopeKey: 'browser:scope',
    };

    expect(
      (await refusalOf(callMachineTool(deps, { ...base, machine: 'missing-runner' }))).reason,
    ).toBe('unknown_machine');
    expect(
      (await refusalOf(callMachineTool(deps, { ...base, machine: 'offline-runner' }))).reason,
    ).toBe('machine_offline');
    expect(
      (
        await refusalOf(
          callMachineTool(deps, { ...base, machine: 'online-runner', tool: 'browser_act' }),
        )
      ).reason,
    ).toBe('tool_not_listed');
    const unready = await refusalOf(
      callMachineTool(deps, { ...base, machine: 'online-runner', tool: 'browser_snapshot' }),
    );
    expect(unready.reason).toBe('tool_not_ready');
    expect(unready.message).toContain('Chrome is not installed on this computer');
  });

  test('hub disconnection and timeout both refuse without accepting a late result', async () => {
    const s = boot();
    const id = machineWithTools(s, 'runner-timeout', [navigate]);
    const fake = fakeHub(new Set([id]));
    const deps = { db: s.db, machineHub: fake.hub as never };
    const base = {
      teamId: s.team.id,
      machine: id,
      tool: 'browser_navigate',
      args: {},
      scopeKey: 'browser:scope',
    };

    const disconnected = callMachineTool(deps, base);
    const first = fake.events.at(-1)?.event;
    if (first?.type !== 'machine.tool') throw new Error('missing first event');
    for (const listener of fake.disconnectListeners) listener(id);
    expect((await refusalOf(disconnected)).reason).toBe('machine_offline');
    expect(
      acceptMachineToolResult(fake.hub as never, id, first.requestId, {
        connectionId: `conn-${id}`,
        result: { ok: true, text: 'too late' },
      }),
    ).toBe(false);

    const timedOut = callMachineTool(deps, { ...base, timeoutMs: 5 });
    expect((await refusalOf(timedOut)).reason).toBe('timeout');
  });
});

describe('POST /api/machine/tool/:requestId', () => {
  test('accepts the runner result for a pending call and returns 404 for an unknown request', async () => {
    const s = boot();
    const apiKey = await issueApiKey(s);
    const enroll = await s.app.request('/api/machine/enroll', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: s.team.id, name: 'tool-runner' }),
    });
    expect(enroll.status).toBe(200);
    const enrolled = (await enroll.json()) as { machineId: string; token: string };
    s.db
      .update(machineTable)
      .set({ capabilities: capabilities([navigate]), online: true })
      .where(eq(machineTable.id, enrolled.machineId))
      .run();
    const release = s.machineHub.subscribeMachine(s.team.id, enrolled.machineId, () => {});
    try {
      const connectionId = s.machineHub.connectionId(enrolled.machineId);
      expect(connectionId).toBeTruthy();
      const sent: MachineStreamEvent[] = [];
      vi.spyOn(s.machineHub, 'sendToMachine').mockImplementation((_machineId, event) => {
        sent.push(event);
        return true;
      });

      const pending = callMachineTool(
        { db: s.db, machineHub: s.machineHub },
        {
          teamId: s.team.id,
          machine: enrolled.machineId,
          tool: 'browser_navigate',
          args: { url: 'https://example.com' },
          scopeKey: 'browser:scope',
        },
      );
      const event = sent[0];
      if (event?.type !== 'machine.tool') throw new Error('missing streamed machine.tool event');
      const response = await s.app.request(`/api/machine/tool/${event.requestId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${enrolled.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId,
          result: { ok: true, text: 'opened through the route' },
        }),
      });
      expect(response.status).toBe(200);
      await expect(pending).resolves.toBe('opened through the route');

      const missing = await s.app.request(`/api/machine/tool/${randomUUID()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${enrolled.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ connectionId, result: { ok: true, text: 'late' } }),
      });
      expect(missing.status).toBe(404);
    } finally {
      release();
    }
  });
});
