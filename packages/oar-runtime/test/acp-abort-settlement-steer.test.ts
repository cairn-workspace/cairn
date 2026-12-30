import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInterruptDeliverOptions } from '@cairn/oar-runtime';
import {
  type AcpRuntimeSession,
  createAcpOarClient,
  createHomeAcpRuntime,
  type HomeAcpRuntime,
} from '@cairn/oar-runtime/acp';
import { afterEach, expect, test } from 'vitest';
import type { AcpStreamRecordPart } from '../src/harnesses/acp/translate.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeTurnHandle {
  readonly input: string;
  emitTurnEnded: (outcome: 'completed' | 'aborted') => void;
  resolve: (outcome?: 'completed' | 'aborted') => void;
}

interface FakeAcpHarness {
  readonly turns: FakeTurnHandle[];
  readonly abortCalls: number;
  readonly disposeCalls: number;
  readonly openSession: () => ReturnType<ReturnType<typeof createAcpOarClient>['openSession']>;
}

function createFakeAcpHarness(opts: {
  readonly sessionId: string;
  readonly onAbort?: (active: FakeTurnHandle | null) => void;
}): FakeAcpHarness {
  const turns: FakeTurnHandle[] = [];
  let abortCalls = 0;
  let disposeCalls = 0;
  let activeTurn: FakeTurnHandle | null = null;
  let onRecord: ((part: AcpStreamRecordPart) => void) | undefined;

  const makeTurnEndedPart = (outcome: 'completed' | 'aborted'): AcpStreamRecordPart => ({
    kind: 'lifecycle',
    at: Date.now(),
    payload: {
      event: 'turn_ended',
      outcome,
      stopReason: outcome === 'aborted' ? 'cancelled' : 'end_turn',
    },
  });

  const acpSession: AcpRuntimeSession = {
    sessionId: opts.sessionId,
    agentId: 'fake-acp',
    agentPid: undefined,
    capabilities: { images: false },
    prompt: (input: string) =>
      new Promise<{ status: 'completed' | 'aborted' }>((resolvePromise) => {
        let endedEmitted = false;
        let resolved = false;
        const handle: FakeTurnHandle = {
          input,
          emitTurnEnded: (outcome) => {
            if (endedEmitted) return;
            endedEmitted = true;
            onRecord?.(makeTurnEndedPart(outcome));
          },
          resolve: (outcome = 'completed') => {
            if (resolved) return;
            resolved = true;
            if (!endedEmitted) handle.emitTurnEnded(outcome);
            if (activeTurn === handle) activeTurn = null;
            resolvePromise({ status: outcome });
          },
        };
        activeTurn = handle;
        turns.push(handle);
      }),
    setModel: async () => ({ ok: true as const }),
    setEffort: async () => ({ ok: true as const }),
    abort: async () => {
      abortCalls += 1;
      opts.onAbort?.(activeTurn);
    },
    dispose: async () => {
      disposeCalls += 1;
    },
  };

  const runtime: HomeAcpRuntime = {
    catalog: async () => ({
      agents: [
        {
          agentId: 'fake-acp',
          name: 'Fake ACP',
          status: 'available',
          protocolVersion: 1,
          agentInfo: null,
          authMethods: [],
          modes: null,
          configOptions: [],
          probedAt: Date.now(),
          models: [{ id: 'fake-model', name: 'Fake Model' }],
        },
      ],
    }),
    openSession: async (openOpts) => {
      onRecord = openOpts.events.onRecord;
      return acpSession;
    },
    invalidate: () => {},
  };

  const client = createAcpOarClient(runtime);

  return {
    turns,
    get abortCalls() {
      return abortCalls;
    },
    get disposeCalls() {
      return disposeCalls;
    },
    openSession: async () => {
      const installation = await client.probeInstallation();
      if (installation.kind !== 'available') throw new Error('expected available fake ACP');
      return await client.openSession(installation, {
        cwd: tmpdir(),
        model: 'fake-acp/fake-model',
      });
    },
  };
}

test('steer succeeds without busy rejection when acp.prompt settles asynchronously after acp.abort', async () => {
  const harness = createFakeAcpHarness({
    sessionId: 'acp-cutin-async',
    onAbort: (active) => {
      if (active === null) return;
      setTimeout(() => active.resolve('aborted'), 25);
    },
  });
  const session = await harness.openSession();

  expect((await session.prompt('first task')).kind).toBe('accepted');
  expect(harness.turns).toHaveLength(1);

  const steered = await session.deliver(
    'steer now',
    buildInterruptDeliverOptions({ maxWaitMs: 200 }),
  );
  expect(steered.landed).toBe('prompted');
  expect(harness.abortCalls).toBe(1);
  expect(harness.turns.map((turn) => turn.input)).toEqual(['first task', 'steer now']);

  harness.turns[1]?.resolve('completed');
  await session.dispose();
});

test('direct abort waits for in-flight acp.prompt settlement so immediate prompt is accepted', async () => {
  const harness = createFakeAcpHarness({
    sessionId: 'acp-direct-abort',
    onAbort: (active) => {
      if (active === null) return;
      setTimeout(() => active.resolve('aborted'), 20);
    },
  });
  const session = await harness.openSession();

  expect((await session.prompt('turn one')).kind).toBe('accepted');
  const aborted = await session.abort();
  expect(aborted.kind).toBe('accepted');

  const second = await session.prompt('turn two');
  expect(second.kind).toBe('accepted');
  expect(harness.turns.map((turn) => turn.input)).toEqual(['turn one', 'turn two']);

  harness.turns[1]?.resolve('completed');
  await session.dispose();
});

test('prompt called synchronously from turn_ended observer waits for microtask settlement without busy rejection', async () => {
  const harness = createFakeAcpHarness({ sessionId: 'acp-turn-end-race' });
  const session = await harness.openSession();

  expect((await session.prompt('turn one')).kind).toBe('accepted');

  let followUpPromise: ReturnType<typeof session.prompt> | undefined;
  const stop = session.rawEvents((rec) => {
    if (
      rec.kind === 'frame' &&
      rec.body.events.some((evt) => evt.kind === 'turn_ended') &&
      followUpPromise === undefined
    ) {
      followUpPromise = session.prompt('turn two');
    }
  });

  harness.turns[0]?.resolve('completed');
  expect(followUpPromise).toBeDefined();
  const followUp = await followUpPromise;
  expect(followUp?.kind).toBe('accepted');
  expect(harness.turns.map((turn) => turn.input)).toEqual(['turn one', 'turn two']);

  stop();
  harness.turns[1]?.resolve('completed');
  await session.dispose();
});

test('concurrent prompt on genuinely busy turn still rejects immediately with busy', async () => {
  const harness = createFakeAcpHarness({ sessionId: 'acp-still-busy' });
  const session = await harness.openSession();

  expect((await session.prompt('active turn')).kind).toBe('accepted');
  const conflict = await session.prompt('should reject');
  expect(conflict.kind).toBe('rejected');
  if (conflict.kind === 'rejected') {
    expect(conflict.code).toBe('busy');
  }

  harness.turns[0]?.resolve('completed');
  await session.dispose();
});

test('dispose unblocks an abort waiting on a hung acp.prompt without hanging', async () => {
  const harness = createFakeAcpHarness({ sessionId: 'acp-hung-dispose' });
  const session = await harness.openSession();

  expect((await session.prompt('hung turn')).kind).toBe('accepted');
  const abortPromise = session.abort();
  await new Promise((resolve) => setTimeout(resolve, 15));
  await session.dispose();

  const abortResult = await abortPromise;
  expect(abortResult.kind).toBe('rejected');
  if (abortResult.kind === 'rejected') {
    expect(abortResult.code).toBe('disposed');
  }
  expect(harness.disposeCalls).toBe(1);
});

test('aborting and steering session A leaves sibling session B untouched', async () => {
  const harnessA = createFakeAcpHarness({
    sessionId: 'acp-sibling-a',
    onAbort: (active) => {
      if (active === null) return;
      setTimeout(() => active.resolve('aborted'), 15);
    },
  });
  const harnessB = createFakeAcpHarness({ sessionId: 'acp-sibling-b' });

  const sessionA = await harnessA.openSession();
  const sessionB = await harnessB.openSession();

  expect((await sessionA.prompt('a-1')).kind).toBe('accepted');
  expect((await sessionB.prompt('b-1')).kind).toBe('accepted');

  const steeredA = await sessionA.deliver(
    'a-steer',
    buildInterruptDeliverOptions({ maxWaitMs: 200 }),
  );
  expect(steeredA.landed).toBe('prompted');
  expect(harnessA.turns.map((turn) => turn.input)).toEqual(['a-1', 'a-steer']);

  const conflictB = await sessionB.prompt('b-2');
  expect(conflictB.kind).toBe('rejected');
  if (conflictB.kind === 'rejected') {
    expect(conflictB.code).toBe('busy');
  }
  expect(harnessB.abortCalls).toBe(0);
  expect(harnessB.turns.map((turn) => turn.input)).toEqual(['b-1']);

  harnessA.turns[1]?.resolve('completed');
  harnessB.turns[0]?.resolve('completed');
  await sessionA.dispose();
  await sessionB.dispose();
});

test.skipIf(process.platform === 'win32')(
  'real ACP subprocess steer succeeds when session/cancel resolves session/prompt asynchronously',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-abort-settle-'));
    tempDirs.push(dir);
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const scriptPath = join(dir, 'async-cancel-acp-agent.mjs');
    const lines = [
      "import { createInterface } from 'node:readline';",
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'let pendingPromptId = null;',
      'const seenPrompts = [];',
      'rl.on("line", (raw) => {',
      '  if (!raw.trim()) return;',
      '  const msg = JSON.parse(raw);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" }, agentCapabilities: {} } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-async-cancel", models: { currentModelId: "m1", availableModels: [{ id: "m1", name: "M1" }] }, configOptions: [] } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    const text = msg.params?.prompt?.[0]?.text ?? "";',
      '    seenPrompts.push(text);',
      '    if (seenPrompts.length === 1) {',
      '      pendingPromptId = msg.id;',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-async-cancel", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } } });',
      '      return;',
      '    }',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-async-cancel", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steered:" + text } } } });',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    const idToCancel = pendingPromptId;',
      '    pendingPromptId = null;',
      '    if (idToCancel !== null) {',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", id: idToCancel, result: { stopReason: "cancelled" } });',
      '      }, 30);',
      '    }',
      '    return;',
      '  }',
      '  if (msg.id !== undefined) {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  }',
      '});',
    ];
    writeFileSync(scriptPath, lines.join('\n'));
    writeFileSync(
      join(home, 'acp.json'),
      JSON.stringify({
        agents: [{ id: 'fake', name: 'Fake', command: process.execPath, args: [scriptPath] }],
      }),
    );

    const homeRuntime = createHomeAcpRuntime(home, { autoDetect: false });
    const client = createAcpOarClient(homeRuntime);
    const installation = await client.probeInstallation();
    expect(installation.kind).toBe('available');
    if (installation.kind !== 'available') return;

    const session = await client.openSession(installation, {
      cwd: dir,
      model: 'fake/m1',
    });

    const texts: string[] = [];
    let turnEnds = 0;
    let resolveSecondEnd: (() => void) | undefined;
    const secondEnded = new Promise<void>((resolve) => {
      resolveSecondEnd = resolve;
    });
    const stop = session.rawEvents((rec) => {
      if (rec.kind !== 'frame') return;
      for (const evt of rec.body.events) {
        if (evt.kind === 'text_delta') texts.push(evt.text);
        if (evt.kind === 'turn_ended') {
          turnEnds += 1;
          if (turnEnds >= 2) resolveSecondEnd?.();
        }
      }
    });

    expect((await session.prompt('slow first turn')).kind).toBe('accepted');
    await new Promise((resolve) => setTimeout(resolve, 40));

    const steered = await session.deliver(
      'urgent redirect',
      buildInterruptDeliverOptions({ maxWaitMs: 500 }),
    );
    expect(steered.landed).toBe('prompted');

    await secondEnded;
    expect(texts.join('')).toContain('steered:urgent redirect');

    stop();
    await session.dispose();
  },
);

test('queue arriving during in-flight abort does not preempt post-abort prompt with busy and drains afterward', async () => {
  const harness = createFakeAcpHarness({
    sessionId: 'acp-abort-concurrent-queue',
    onAbort: (active) => {
      if (active === null) return;
      setTimeout(() => active.resolve('aborted'), 25);
    },
  });
  const session = await harness.openSession();

  expect((await session.prompt('turn one')).kind).toBe('accepted');
  const abortPromise = session.abort();
  const queued = await session.deliver('queued during abort', { when: 'after_turn' });
  expect(queued.landed).toBe('queued');

  expect((await abortPromise).kind).toBe('accepted');
  expect((await session.prompt('urgent steer')).kind).toBe('accepted');
  expect(harness.turns.map((turn) => turn.input)).toEqual(['turn one', 'urgent steer']);

  harness.turns[1]?.resolve('completed');
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(harness.turns.map((turn) => turn.input)).toEqual([
    'turn one',
    'urgent steer',
    'queued during abort',
  ]);

  harness.turns[2]?.resolve('completed');
  await session.dispose();
});

test('direct abort with a held queued input leaves session idle and preserves withdrawability', async () => {
  const harness = createFakeAcpHarness({
    sessionId: 'acp-abort-held-withdraw',
    onAbort: (active) => {
      if (active === null) return;
      setTimeout(() => active.resolve('aborted'), 15);
    },
  });
  const session = await harness.openSession();

  expect((await session.prompt('turn one')).kind).toBe('accepted');
  const queued = await session.deliver('queued later', { when: 'after_turn' });
  expect(queued.landed).toBe('queued');

  expect((await session.abort()).kind).toBe('accepted');
  expect(harness.turns.map((turn) => turn.input)).toEqual(['turn one']);
  expect((await session.withdraw?.(queued.inputId))?.kind).toBe('accepted');
  expect((await session.prompt('fresh prompt')).kind).toBe('accepted');
  expect(harness.turns.map((turn) => turn.input)).toEqual(['turn one', 'fresh prompt']);

  harness.turns[1]?.resolve('completed');
  await session.dispose();
});

test('synchronous turn_ended prompt waiter is not preempted with busy by a held queued input', async () => {
  const harness = createFakeAcpHarness({ sessionId: 'acp-turn-end-held-race' });
  const session = await harness.openSession();

  expect((await session.prompt('turn one')).kind).toBe('accepted');
  const queued = await session.deliver('queued later', { when: 'after_turn' });
  expect(queued.landed).toBe('queued');

  let followUpPromise: ReturnType<typeof session.prompt> | undefined;
  const stop = session.rawEvents((rec) => {
    if (
      rec.kind === 'frame' &&
      rec.body.events.some((evt) => evt.kind === 'turn_ended') &&
      followUpPromise === undefined
    ) {
      followUpPromise = session.prompt('observer prompt');
    }
  });

  harness.turns[0]?.resolve('completed');
  expect(followUpPromise).toBeDefined();
  const followUp = await followUpPromise;
  expect(followUp?.kind).toBe('accepted');
  expect(harness.turns.map((turn) => turn.input)).toEqual(['turn one', 'observer prompt']);

  stop();
  harness.turns[1]?.resolve('completed');
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(harness.turns.map((turn) => turn.input)).toEqual([
    'turn one',
    'observer prompt',
    'queued later',
  ]);

  harness.turns[2]?.resolve('completed');
  await session.dispose();
});
