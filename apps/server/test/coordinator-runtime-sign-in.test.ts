import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  createAcpOarRuntime,
  createHomeAcpRuntime,
  type InstallationSnapshot,
  type Runtime,
} from '@cairn/oar-runtime';
import {
  DOUBAO_ACP_AGENT_ID,
  type MachineCapabilities,
  type OarRuntimeInventoryEntry,
  turnErrorKind,
} from '@cairn/shared';
import { and, eq, like } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { setCoordinatorWake } from '../src/runtime/coordinator/coordinator-context.js';
import * as coordinatorWaits from '../src/runtime/coordinator/coordinator-quota-resume.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { getChiefEnvelope } from '../src/runtime/coordinator/status.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const MODEL = 'person-deepseek-v4-1-flash-261017';
const silentLogger = pino({ level: 'silent' });
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setCoordinatorWake(() => {});
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

function seedThread(s: TestServer, threadId: string): void {
  const createdAt = nowMs();
  const chiefId = `chief-${s.user.id}-${s.team.id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Doubao thread',
      createdAt,
      updatedAt: createdAt,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: createdAt,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

function doubaoInventory(installState: 'available' | 'not_found'): OarRuntimeInventoryEntry {
  return {
    runtime: 'doubao',
    installState,
    ...(installState === 'available' ? { version: '2.41.1' } : {}),
    installable: true,
    authState: installState === 'available' ? 'logged_out' : 'unknown',
    probedAt: nowMs(),
  } as OarRuntimeInventoryEntry;
}

function coordinatorHostCapabilities(opts: {
  installed: boolean;
  signedIn: boolean;
  expired?: boolean;
}): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    runtimes: [doubaoInventory(opts.installed ? 'available' : 'not_found')],
    ...(opts.installed
      ? {
          accounts: {
            doubao: opts.signedIn
              ? {
                  activeAccountId: 'doubao-1',
                  accounts: [{ id: 'doubao-1', label: '豆包', state: 'signed-in', paused: false }],
                }
              : opts.expired === true
                ? {
                    activeAccountId: 'doubao-1',
                    accounts: [
                      {
                        id: 'doubao-1',
                        label: '豆包',
                        state: 'signed-out',
                        hostLogin: true,
                        paused: false,
                      },
                    ],
                  }
                : { activeAccountId: null, accounts: [] },
          },
        }
      : {}),
  } as MachineCapabilities;
}

function laptopWithDoubao(): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    acp: {
      agents: [
        {
          id: DOUBAO_ACP_AGENT_ID,
          name: '豆包 (Doubao)',
          status: 'available',
          source: 'auto',
          version: '2.41.1',
          models: [{ id: MODEL, name: 'DeepSeek V4.1 Flash' }],
        },
      ],
    },
  } as MachineCapabilities;
}

function missingAcpRuntime(): Runtime {
  const base = createCoordinatorRuntimeRegistry().get('pi');
  return {
    ...base,
    id: 'acp',
    async installation(): Promise<InstallationSnapshot> {
      return { kind: 'not_found' };
    },
  };
}

function writeDoubaoAgent(dir: string, signedInMarker: string): string {
  const scriptPath = join(dir, 'fake-doubao-acp.mjs');
  writeFileSync(
    scriptPath,
    [
      "import { existsSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      `const SIGNED_IN = ${JSON.stringify(signedInMarker)};`,
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (raw) => {',
      '  if (!raw.trim()) return;',
      '  const msg = JSON.parse(raw);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "doubao", version: "2.41.1" }, agentCapabilities: { loadSession: true } } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    if (!existsSync(SIGNED_IN)) {',
      '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required: Run doubao login in a terminal and reconnect." } });',
      '      return;',
      '    }',
      `    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "doubao-sess", models: { currentModelId: ${JSON.stringify(MODEL)}, availableModels: [{ id: ${JSON.stringify(MODEL)}, name: "DeepSeek V4.1 Flash" }] } } });`,
      '    return;',
      '  }',
      '  if (msg.method === "session/set_model") { send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }',
      '  if (msg.method === "session/prompt") {',
      '    const sid = msg.params?.sessionId;',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "seen", title: "list_tasks", status: "completed" } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "doubao answered" } } } });',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
    ].join('\n'),
  );
  return scriptPath;
}

function startDoubaoCoordinator(s: TestServer, dir: string, acp: Runtime) {
  const coordinator = startCoordinator({
    machine: {
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      user: s.user,
      machineHub: s.machineHub,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
      dataDir: dir,
    },
    storageDir: join(dir, 'streams'),
    logger: silentLogger,
    oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { acp } }),
    tickMs: 60_000,
  });
  disposables.push(() => coordinator.close());
  setCoordinatorWake(coordinator.wake);
  return coordinator;
}

function turnErrors(s: TestServer, threadId: string) {
  return s.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), like(chiefMessage.id, 'chief-err-%')))
    .all()
    .map((row) => JSON.parse(String(row.content)) as Record<string, unknown>);
}

function setup(
  threadId: string,
  host: { installed: boolean; signedIn: boolean; expired?: boolean; alone?: boolean },
) {
  const s = bootServer({ claimHoldMs: 100 });
  disposables.push(() => s.dispose());
  if (host.alone !== true) {
    insertMachine(s, { name: 'laptop', kind: 'remote', capabilities: laptopWithDoubao() });
  }
  const hostId = insertMachine(s, {
    name: hostname(),
    kind: 'local',
    capabilities: coordinatorHostCapabilities(host),
  });
  seedRoute(s, 'coordinator', { provider: 'acp:doubao', modelId: MODEL });
  seedThread(s, threadId);
  const dir = makeTestTempDir('coord-runtime-sign-in-');
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  return { s, hostId, dir };
}

describe('a Coordinator model whose runtime is missing on the Coordinator host', () => {
  test('waits for Cairn to install Doubao there instead of failing as unknown', async () => {
    const { s, hostId, dir } = setup('thread-doubao-missing', {
      installed: false,
      signedIn: false,
    });
    const pushed = vi.spyOn(s.machineHub, 'pushRuntimeUpdate');
    const coordinator = startDoubaoCoordinator(s, dir, missingAcpRuntime());

    sendChiefMessage({ db: s.db, hub: s.hub, user: s.user }, s.team.id, {
      threadId: 'thread-doubao-missing',
      content: '测试',
    });
    await coordinator.idle();

    const [error] = turnErrors(s, 'thread-doubao-missing');
    expect(error).toMatchObject({
      failureCode: 'not_installed',
      block: { reason: 'not_installed', machineId: hostId, vendor: 'doubao' },
    });
    expect(turnErrorKind(String(error?.message), String(error?.failureCode))).toBe('install');
    expect(pushed).toHaveBeenCalledWith(hostId, 'doubao');
  });
});

function signedOutDoubao(threadId: string, opts: { hostStillReportsSignedIn?: boolean } = {}) {
  const { s, hostId, dir } = setup(threadId, {
    installed: true,
    signedIn: opts.hostStillReportsSignedIn === true,
  });
  const acpHome = join(dir, 'acp-home');
  mkdirSync(acpHome, { recursive: true });
  const signedInMarker = join(dir, 'doubao-signed-in');
  writeFileSync(
    join(acpHome, 'acp.json'),
    JSON.stringify({
      agents: [
        {
          id: DOUBAO_ACP_AGENT_ID,
          name: '豆包 (Doubao)',
          command: process.execPath,
          args: [writeDoubaoAgent(dir, signedInMarker)],
        },
      ],
    }),
  );
  const acp = createAcpOarRuntime(createHomeAcpRuntime(acpHome, { autoDetect: false }));
  const coordinator = startDoubaoCoordinator(s, dir, acp);
  const deps = { db: s.db, hub: s.hub, user: s.user };
  const signIn = () => {
    writeFileSync(signedInMarker, '');
    s.db
      .update(machineTable)
      .set({ capabilities: coordinatorHostCapabilities({ installed: true, signedIn: true }) })
      .where(eq(machineTable.id, hostId))
      .run();
  };
  const replies = () =>
    s.db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
      .all()
      .map((row) => JSON.stringify(row.content));
  const token = `machine-token-${hostId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, hostId))
    .run();
  const hostReportsSignedOut = () =>
    s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        capabilities: coordinatorHostCapabilities({ installed: true, signedIn: false }),
      }),
    });
  return { s, hostId, coordinator, deps, signIn, replies, hostReportsSignedOut };
}

describe('a Coordinator model whose vendor is signed out on the Coordinator host', () => {
  test('shows the sign-in guide before sending, parks the message, and sends it once after sign-in', async () => {
    const threadId = 'thread-doubao-signed-out';
    const { s, hostId, coordinator, deps, signIn, replies } = signedOutDoubao(threadId);

    expect(getChiefEnvelope(deps, s.team.id, threadId).outage).toMatchObject({
      block: { reason: 'signed_out', machineId: hostId, vendor: 'doubao' },
    });

    sendChiefMessage(deps, s.team.id, { threadId, content: '测试' });
    await coordinator.idle();

    const [error] = turnErrors(s, threadId);
    expect(error).toMatchObject({
      failureCode: 'signed_out',
      block: { reason: 'signed_out', machineId: hostId, vendor: 'doubao' },
    });
    expect(turnErrorKind(String(error?.message), String(error?.failureCode))).toBe('sign-in');

    coordinatorWaits.sweepCoordinatorQuotaRetries(deps, nowMs() + 120_000);
    await coordinator.idle();
    expect(turnErrors(s, threadId)).toHaveLength(1);

    signIn();
    expect(getChiefEnvelope(deps, s.team.id, threadId).outage ?? null).toBeNull();

    coordinatorWaits.sweepCoordinatorQuotaRetries(deps, nowMs());
    await coordinator.idle();
    coordinatorWaits.sweepCoordinatorQuotaRetries(deps, nowMs());
    await coordinator.idle();

    expect(replies()).toEqual([expect.stringContaining('doubao answered')]);
    expect(turnErrors(s, threadId)).toEqual([]);
  });

  test('an expired host login is signed in again instead of offering a second login', () => {
    const threadId = 'thread-doubao-expired';
    const { s, hostId } = setup(threadId, { installed: true, signedIn: false, expired: true });
    const deps = { db: s.db, hub: s.hub, user: s.user };

    expect(getChiefEnvelope(deps, s.team.id, threadId).outage).toMatchObject({
      block: {
        reason: 'signed_out',
        machineId: hostId,
        vendor: 'doubao',
        signInAgainAccountId: 'doubao-1',
      },
    });
  });

  test('a sign-out or sign-in the Coordinator host reports tells open pages to show or clear the guide', async () => {
    const threadId = 'thread-doubao-presence';
    const { s, hostId } = setup(threadId, { installed: true, signedIn: true });
    const token = `machine-token-${hostId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, hostId))
      .run();
    const events: string[] = [];
    s.hub.subscribe(s.team.id, {
      send: async (payload) => {
        events.push((payload as { type: string }).type);
      },
    });
    const report = (signedIn: boolean) =>
      s.app.request('/api/machine/presence', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          capabilities: coordinatorHostCapabilities({ installed: true, signedIn, expired: true }),
        }),
      });

    const chiefUpdates = () => events.filter((type) => type === 'chief.updated');

    expect((await report(false)).status).toBe(200);
    await vi.waitFor(() => expect(chiefUpdates()).toHaveLength(1));

    expect((await report(true)).status).toBe(200);
    await vi.waitFor(() => expect(chiefUpdates()).toHaveLength(2));
  });

  test('the guide leaves out a model name no runner can tell while the only Doubao host is signed out', () => {
    const threadId = 'thread-doubao-alone';
    const { s } = setup(threadId, { installed: true, signedIn: false, expired: true, alone: true });
    const deps = { db: s.db, hub: s.hub, user: s.user };

    expect(getChiefEnvelope(deps, s.team.id, threadId).outage).toMatchObject({
      reason: 'runtime-block',
      model: null,
      block: { reason: 'signed_out', vendor: 'doubao' },
    });
  });

  test('a message that failed before the host reported the sign-out waits for sign-in like a parked one', async () => {
    const threadId = 'thread-doubao-late-report';
    const { s, hostId, coordinator, deps, signIn, replies, hostReportsSignedOut } = signedOutDoubao(
      threadId,
      { hostStillReportsSignedIn: true },
    );

    sendChiefMessage(deps, s.team.id, { threadId, content: '测试' });
    await coordinator.idle();
    expect(turnErrors(s, threadId)).toEqual([
      expect.not.objectContaining({ block: expect.anything() }),
    ]);

    expect((await hostReportsSignedOut()).status).toBe(200);
    expect(turnErrors(s, threadId)).toEqual([
      expect.objectContaining({
        failureCode: 'signed_out',
        block: expect.objectContaining({ reason: 'signed_out', machineId: hostId }),
      }),
    ]);

    signIn();
    coordinatorWaits.sweepCoordinatorQuotaRetries(deps, nowMs());
    await coordinator.idle();

    expect(replies()).toEqual([expect.stringContaining('doubao answered')]);
    expect(turnErrors(s, threadId)).toEqual([]);
  });

  test('a message sent after sign-in but before the rerun is answered along with the parked one', async () => {
    const threadId = 'thread-doubao-second-message';
    const { s, coordinator, deps, signIn, replies } = signedOutDoubao(threadId);

    sendChiefMessage(deps, s.team.id, { threadId, content: '第一条' });
    await coordinator.idle();
    expect(turnErrors(s, threadId)).toHaveLength(1);

    signIn();
    sendChiefMessage(deps, s.team.id, { threadId, content: '第二条' });
    await coordinator.idle();
    await coordinator.idle();

    expect(replies()).toEqual([expect.stringContaining('doubao answered')]);
    const consumed = s.db
      .select()
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'consumed')))
      .all();
    expect(
      consumed.some((row) => row.content.includes('第一条') && row.content.includes('第二条')),
    ).toBe(true);
    expect(turnErrors(s, threadId)).toEqual([]);
  });
});

describe('a Coordinator model whose server-host account is signed out', () => {
  test('keeps the owner pick and guides sign-in on the Coordinator host', async () => {
    const threadId = 'thread-codex-signed-out';
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    seedRoute(s, 'coordinator');
    seedThread(s, threadId);
    s.db
      .update(chiefThread)
      .set({ modelChoice: { provider: 'openai-codex', modelId: 'gpt-5.5', thinkingLevel: null } })
      .where(eq(chiefThread.id, threadId))
      .run();
    const dir = makeTestTempDir('coord-server-sign-in-');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const coordinator = startDoubaoCoordinator(s, dir, missingAcpRuntime());
    const deps = { db: s.db, hub: s.hub, user: s.user };
    const block = { reason: 'signed_out', machineId: 'server', vendor: 'codex' };

    expect(getChiefEnvelope(deps, s.team.id, threadId).outage).toMatchObject({ block });
    sendChiefMessage(deps, s.team.id, { threadId, content: '测试' });
    await coordinator.idle();
    expect(turnErrors(s, threadId)).toEqual([
      expect.objectContaining({ failureCode: 'signed_out', block: expect.objectContaining(block) }),
    ]);
  });
});
