import { type MachineCapabilities, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, session as sessionTable, team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { acceptMachineToolResult } from '../src/services/machine-tool-calls.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { dispatchOarWorkerSession } from '../src/services/queued-send.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-runner-window';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

// The pre-OAR runner protocol the Mac mini still reports in production.
const LEGACY_RUNNER: MachineCapabilities = { mcpServers: [], skills: [], runnerProtocolVersion: 1 };
// The last runner before server-owned run epochs: it bumps epochs itself and sends no
// `runEpoch` on status or `requestId` on host tools, so the server cannot admit its reports.
const PRE_EPOCH_RUNNER: MachineCapabilities = {
  mcpServers: [],
  skills: [],
  runnerProtocolVersion: 4,
};
// An OAR runner from before presence carried a protocol at all.
const UNVERSIONED_RUNNER: MachineCapabilities = { mcpServers: [], skills: [] };
const CURRENT_RUNNER: MachineCapabilities = {
  mcpServers: [],
  skills: [],
  runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
};

function connectedRunner(s: TestServer, name: string, capabilities: MachineCapabilities) {
  const id = insertMachine(s, { name });
  s.db.update(machineTable).set({ capabilities }).where(eq(machineTable.id, id)).run();
  const events: unknown[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, id, (event) => events.push(event));
  disposables.unshift(release);
  return { id, events };
}

function ownerDispatch(s: TestServer, body: Record<string, unknown>) {
  return s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Inspect the repository', cwd: '/tmp/project', ...body }),
  });
}

function workerSessions(s: TestServer) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.kind, 'worker')).all();
}

describe('OAR dispatch refuses runners outside the protocol window', () => {
  test.each([
    { label: 'the legacy runner protocol', capabilities: LEGACY_RUNNER },
    { label: 'protocol 4 (before server-owned run epochs)', capabilities: PRE_EPOCH_RUNNER },
    { label: 'no runner protocol', capabilities: UNVERSIONED_RUNNER },
  ])(
    'owner dispatch to a runner reporting $label gets a typed 409 and the runner gets nothing',
    async ({ capabilities }) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => s.dispose());
      const old = connectedRunner(s, 'mac-mini', capabilities);

      const response = await ownerDispatch(s, { machineId: old.id, clientMessageId: 'client-old' });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ reason: 'runner_out_of_window' });
      expect(old.events).toEqual([]);
      expect(workerSessions(s)).toEqual([]);
    },
  );

  test('dispatch without a named runner skips connected runners outside the window', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const old = connectedRunner(s, 'mac-mini', LEGACY_RUNNER);
    s.db.update(team).set({ defaultMachineId: old.id }).where(eq(team.id, s.team.id)).run();

    const onlyOld = await ownerDispatch(s, { clientMessageId: 'client-only-old' });
    expect(onlyOld.status).toBe(409);
    expect(await onlyOld.json()).toMatchObject({ reason: 'runner_out_of_window' });

    const current = connectedRunner(s, 'tw-dev', CURRENT_RUNNER);
    const routed = await ownerDispatch(s, { clientMessageId: 'client-routed' });
    expect(routed.status).toBe(200);
    expect(((await routed.json()) as { machineId: string }).machineId).toBe(current.id);
    expect(old.events).toEqual([]);
    expect(current.events).toHaveLength(1);
  });

  test('a queued build send refuses a runner outside the window with the same typed 409', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const old = connectedRunner(s, 'mac-mini', LEGACY_RUNNER);

    let refusal: unknown;
    try {
      dispatchOarWorkerSession(
        { db: s.db, machineHub: s.machineHub, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
        {
          sessionId: 'worker-queued-1',
          teamId: s.team.id,
          projectId: null,
          prompt: 'Continue the build',
        },
      );
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(HttpError);
    expect(refusal).toMatchObject({ status: 409, reason: 'runner_out_of_window' });
    expect(old.events).toEqual([]);
    expect(workerSessions(s)).toEqual([]);
  });

  test('coordinator MCP machine tools invoke the explicitly named in-window machine, not the first runner by id', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const tool = {
      name: 'browser_navigate' as const,
      description: 'Open a URL.',
      inputSchema: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
      ready: true,
    };
    const first = connectedRunner(s, 'a-first', { ...CURRENT_RUNNER, machineTools: [tool] });
    const named = connectedRunner(s, 'z-named', { ...CURRENT_RUNNER, machineTools: [tool] });
    expect(first.id < named.id).toBe(true);

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: 'coord-session-window',
      attachmentsDir: s.attachmentsDir,
    });

    const mounted = tools.find((candidate) => candidate.name === 'machine_browser_navigate');
    expect(mounted).toBeDefined();
    expect(mounted?.inputSchema).toMatchObject({
      properties: { machine: { type: 'string' }, url: { type: 'string' } },
      required: expect.arrayContaining(['machine', 'url']),
    });

    const pending = mounted?.invoke({ machine: 'z-named', url: 'https://example.com' });
    expect(pending).toBeDefined();
    expect(first.events).toEqual([]);
    expect(named.events).toHaveLength(1);
    const event = named.events[0];
    if (
      typeof event !== 'object' ||
      event === null ||
      (event as { type?: unknown }).type !== 'machine.tool'
    ) {
      throw new Error('the named machine did not receive a machine.tool event');
    }
    const typed = event as { type: 'machine.tool'; requestId: string };
    const connectionId = s.machineHub.connectionId(named.id);
    expect(connectionId).toBeTruthy();
    expect(
      acceptMachineToolResult(s.machineHub, named.id, typed.requestId, {
        connectionId: connectionId ?? 'missing',
        result: { ok: true, text: 'opened on the named machine' },
      }),
    ).toBe(true);
    await expect(pending).resolves.toBe('opened on the named machine');
  });

  test('coordinator MCP mounts no machine-bound tool when no team machine lists machine tools', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    connectedRunner(s, 'plain-runner', CURRENT_RUNNER);
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: 'coord-session-no-machines',
      attachmentsDir: s.attachmentsDir,
    });
    expect(tools.some((tool) => tool.name.startsWith('machine_'))).toBe(false);
  });
});
