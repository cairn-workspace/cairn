import { type MachineCapabilities, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, session as sessionTable, team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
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

  test('coordinator MCP remote runner proxy skips an earlier-sorted protocol-1 runner for an in-window runner', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const old = connectedRunner(s, 'a-legacy', LEGACY_RUNNER);
    const current = connectedRunner(s, 'z-current', CURRENT_RUNNER);
    expect(old.id < current.id).toBe(true);

    const proxiedMachineIds: string[] = [];
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: 'coord-session-window',
      attachmentsDir: s.attachmentsDir,
      remoteRunnerProxy: async (args) => {
        proxiedMachineIds.push(args.machineId);
        return { ok: true };
      },
    });

    const cua = tools.find((tool) => tool.name === 'cua_driver');
    expect(cua).toBeDefined();
    await cua?.invoke({ action: 'screenshot' });
    expect(proxiedMachineIds).toEqual([current.id]);
  });
});
