import { join } from 'node:path';
import {
  chiefIdFormat,
  computerActivitySchema,
  computerStateEventSchema,
  type MachineStreamEvent,
  type MachineTool,
  RUNNER_PROTOCOL_VERSION,
  teamStreamEventSchema,
} from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BROWSER_ACTIVITY_IDLE_MS,
  pinAgentBrowserComputer,
} from '../src/services/agent-browser-computer.js';
import { acceptMachineToolResult } from '../src/services/machine-tool-calls.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const s of servers.splice(0)) s.dispose();
});

const OWNER_TOKEN = 'browser-activity-owner-token';

function boot(): TestServer {
  const s = bootServer({ authToken: OWNER_TOKEN });
  servers.push(s);
  return s;
}

const browserTools: MachineTool[] = [
  {
    name: 'browser_navigate',
    description: 'Open URL.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    ready: true,
  },
  {
    name: 'browser_snapshot',
    description: 'Snapshot page.',
    inputSchema: { type: 'object', properties: {} },
    ready: true,
  },
  {
    name: 'browser_act',
    description: 'Act on page.',
    inputSchema: {
      type: 'object',
      properties: { actions: { type: 'array' } },
      required: ['actions'],
    },
    ready: true,
  },
];

async function getComputers(s: TestServer) {
  const res = await s.app.request('/api/computers', {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    computers: Array<{
      id: string;
      kind: string;
      scopeKey: string;
      machine: { id: string; name: string };
      activity: unknown;
    }>;
  };
  return body.computers;
}

describe('Coordinator browser activity on GET /api/computers', () => {
  test('reports activity.inUse from browser tool start through the idle window and publishes computer.state on flips', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T20:00:00Z'));

    const s = boot();
    const machineId = insertMachine(s, {
      name: 'tw-dev',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'linux',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        machineTools: browserTools,
      },
    });

    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    pinAgentBrowserComputer(s.db, s.team.id, chiefId, machineId);

    const beforeComputers = await getComputers(s);
    const beforeBrowser = beforeComputers.find((c) => c.kind === 'browser');
    expect(beforeBrowser?.activity).toBeNull();

    const teamEvents: Array<{ type?: string }> = [];
    const unsubTeam = s.hub.subscribe(s.team.id, {
      send: async (payload) => {
        teamEvents.push(payload as { type?: string });
      },
    });

    const machineFrames: Extract<MachineStreamEvent, { type: 'machine.tool' }>[] = [];
    const unsubMachine = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      if (event.type === 'machine.tool') machineFrames.push(event);
    });

    try {
      const store = new OarStreamStore({
        db: s.db,
        streamsDir: join(s.reposDir, 'oar-streams'),
      });
      const tools = buildCoordinatorMcpTools({
        db: s.db,
        store,
        machineHub: s.machineHub,
        secretBox: s.secretBox,
        hub: s.hub,
        user: s.user,
        teamId: s.team.id,
        sessionId: 'coord-session-1',
        threadId: 'chief-thread-browser-1',
        attachmentsDir: s.attachmentsDir,
        turnPrompt: () => 'Check the live status page headline on tw-dev',
      });

      const navigateTool = tools.find((t) => t.name === 'machine_browser_navigate');
      const snapshotTool = tools.find((t) => t.name === 'machine_browser_snapshot');
      expect(navigateTool).toBeDefined();
      expect(snapshotTool).toBeDefined();

      // Start browser_navigate: inUse flips false -> true immediately while call is still in-flight
      const navPromise = navigateTool!.invoke({
        machine: 'tw-dev',
        url: 'https://example.com/status',
      });

      expect(teamEvents.filter((e) => e.type === 'computer.state')).toHaveLength(1);
      expect(machineFrames).toHaveLength(1);

      const duringCall = (await getComputers(s)).find((c) => c.kind === 'browser');
      const parsedDuring = computerActivitySchema.parse(duringCall?.activity);
      expect(parsedDuring).toMatchObject({
        inUse: true,
        title: 'Check the live status page headline on tw-dev',
        todoId: null,
        threadId: 'chief-thread-browser-1',
      });

      // Finish browser_navigate
      const connId = s.machineHub.connectionId(machineId);
      expect(connId).toBeDefined();
      expect(
        acceptMachineToolResult(s.machineHub, machineId, machineFrames[0]!.requestId, {
          connectionId: connId!,
          result: { ok: true, text: 'navigated' },
        }),
      ).toBe(true);
      await navPromise;

      // Halfway through the idle window: still inUse, no extra computer.state flip
      vi.advanceTimersByTime(Math.floor(BROWSER_ACTIVITY_IDLE_MS / 2));
      const midIdle = (await getComputers(s)).find((c) => c.kind === 'browser');
      expect(computerActivitySchema.parse(midIdle?.activity).inUse).toBe(true);
      expect(teamEvents.filter((e) => e.type === 'computer.state')).toHaveLength(1);

      // Start and finish browser_snapshot inside the window: refreshes idle window without extra flip
      const snapPromise = snapshotTool!.invoke({ machine: 'tw-dev' });
      expect(machineFrames).toHaveLength(2);
      expect(teamEvents.filter((e) => e.type === 'computer.state')).toHaveLength(1);
      expect(
        acceptMachineToolResult(s.machineHub, machineId, machineFrames[1]!.requestId, {
          connectionId: connId!,
          result: { ok: true, text: '<h1>All Systems Operational</h1>' },
        }),
      ).toBe(true);
      await snapPromise;

      // 20s after snapshot (would have expired after first navigate, but snapshot extended window)
      vi.advanceTimersByTime(20_000);
      const extended = (await getComputers(s)).find((c) => c.kind === 'browser');
      expect(computerActivitySchema.parse(extended?.activity).inUse).toBe(true);
      expect(teamEvents.filter((e) => e.type === 'computer.state')).toHaveLength(1);

      // Past the full 30s idle window after snapshot ended: flips to idle and pushes computer.state
      vi.advanceTimersByTime(BROWSER_ACTIVITY_IDLE_MS - 20_000 + 50);
      const computerStateEvents = teamEvents.filter((e) => e.type === 'computer.state');
      expect(computerStateEvents).toHaveLength(2);
      for (const ev of computerStateEvents) {
        expect(computerStateEventSchema.parse(ev)).toEqual({ type: 'computer.state' });
        expect(teamStreamEventSchema.parse(ev)).toEqual({ type: 'computer.state' });
      }

      const afterIdle = (await getComputers(s)).find((c) => c.kind === 'browser');
      const parsedAfter = computerActivitySchema.parse(afterIdle?.activity);
      expect(parsedAfter).toMatchObject({
        inUse: false,
        title: 'Check the live status page headline on tw-dev',
        todoId: null,
        threadId: 'chief-thread-browser-1',
      });
    } finally {
      unsubMachine();
      unsubTeam();
    }
  });
});
