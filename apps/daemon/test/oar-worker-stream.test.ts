import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ComputerCall,
  MachineComputerFramesBody,
  MachineComputerFramesResponse,
  MachineOarSessionStatusBody,
  MachineOarWorkerEvent,
  MachineStreamEvent,
  StreamAppendRequest,
} from '@cairn/shared';
import { machineStreamEventSchema } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { connectOarMachineRunner } from '../src/engine/machine-oar-runner.js';
import type { OarWorkerRunInput, OarWorkerRunResult } from '../src/engine/oar/worker-adapter.js';
import {
  createOarWorkerStreamEventHandler,
  OarWorkerSessionDispatcher,
  startOarWorkerMachineStream,
} from '../src/engine/oar/worker-stream.js';
import { normalizeOarComputerCall } from '../src/engine/oar/worker-stream-events.js';
import { MachineClient } from '../src/machine/client.js';
import { statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';
import { DAEMON_VERSION } from '../src/machine/version.js';
import { createWorkspaceFileService } from '../src/workspace/file-read.js';
import { testTempDir } from './test-temp-dir.js';

const DISPATCH: MachineOarWorkerEvent = {
  type: 'oar.worker',
  sessionId: 'session-1',
  runtime: 'antigravity',
  prompt: 'Inspect the repository',
  runEpoch: 1,
  clientMessageId: 'client-1',
};

const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

const COMPLETED: OarWorkerRunResult = {
  status: 'completed',
  runtimeSessionId: 'agy-native-1',
  unackedRecords: [],
};

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function sseBody(events: readonly unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

function oarSessionStatusResponse(status: 'active' | 'failed') {
  return {
    session: {
      id: 's1',
      teamId: 'team-1',
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: 'agy-native-1',
      machineId: 'machine-1',
      status,
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 100,
      disposeAfterIdleMs: null,
      createdAt: 1,
      updatedAt: 2,
      closedAt: null,
    },
  };
}

describe('machine client OAR stream contracts', () => {
  test('decodes an oar.worker dispatch frame from the machine SSE stream', async () => {
    const seen: MachineStreamEvent[] = [];
    const requests: { path: string; authorization: string | null; accept: string | null }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      requests.push({
        path: url.pathname,
        authorization: headers.get('authorization'),
        accept: headers.get('accept'),
      });
      return new Response(sseBody([{ type: 'hello', connectionId: 'connection-1' }, DISPATCH]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    const client = new MachineClient({
      serverUrl: 'http://server',
      getToken: () => 'machine-token',
      fetchImpl,
    });

    await client.stream(new AbortController().signal, (event) => seen.push(event));

    expect(requests).toEqual([
      {
        path: '/api/machine/stream',
        authorization: 'Bearer machine-token',
        accept: 'text/event-stream',
      },
    ]);
    expect(seen).toEqual([{ type: 'hello', connectionId: 'connection-1' }, DISPATCH]);
  });

  test('reports an unknown frame with a sessionId as failed and continues the stream', async () => {
    const seen: MachineStreamEvent[] = [];
    const posts: { path: string; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/machine/stream') {
        return new Response(
          sseBody([
            { type: 'oar.worker.nonsense', sessionId: 's1', runEpoch: 2 },
            { type: 'hello', connectionId: 'connection-2' },
          ]),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      posts.push({
        path: url.pathname,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return Response.json(oarSessionStatusResponse('failed'));
    };
    const client = new MachineClient({ serverUrl: 'http://server', fetchImpl });

    await client.stream(new AbortController().signal, (event) => seen.push(event));

    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[0]).toMatchObject({
      path: '/api/machine/oar/sessions/s1/append',
      body: {
        sessionId: 's1',
        runEpoch: 2,
        records: [
          expect.objectContaining({
            kind: 'error',
            payload: expect.objectContaining({
              event: 'unknown_stream_event',
              failure: 'invalid_request',
              outcome: 'failed',
            }),
          }),
        ],
      },
    });
    expect(posts[1]).toEqual({
      path: '/api/machine/oar/sessions/s1/status',
      body: { sessionId: 's1', runEpoch: 2, status: 'failed' },
    });
    expect(seen).toEqual([{ type: 'hello', connectionId: 'connection-2' }]);
  });

  test('logs an unknown frame without a sessionId once per type and continues the stream', async () => {
    const seen: MachineStreamEvent[] = [];
    const warnings: unknown[][] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args);
    });
    const fetchImpl: typeof fetch = async () =>
      new Response(
        sseBody([
          { type: 'oar.worker.nonsense' },
          { type: 'oar.worker.nonsense' },
          { type: 'hello', connectionId: 'connection-3' },
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    const client = new MachineClient({ serverUrl: 'http://server', fetchImpl });

    try {
      await client.stream(new AbortController().signal, (event) => seen.push(event));
    } finally {
      warn.mockRestore();
    }

    expect(warnings).toHaveLength(1);
    expect(seen).toEqual([{ type: 'hello', connectionId: 'connection-3' }]);
  });

  test('logs an unknown frame with a blank sessionId instead of posting a status', async () => {
    const seen: MachineStreamEvent[] = [];
    const posts: string[] = [];
    const warnings: unknown[][] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args);
    });
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/machine/stream') {
        return new Response(
          sseBody([
            { type: 'oar.worker.blank-session', sessionId: '   ' },
            { type: 'hello', connectionId: 'connection-blank' },
          ]),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      posts.push(url.pathname);
      return Response.json(oarSessionStatusResponse('failed'));
    };
    const client = new MachineClient({ serverUrl: 'http://server', fetchImpl });

    try {
      await client.stream(new AbortController().signal, (event) => seen.push(event));
    } finally {
      warn.mockRestore();
    }

    expect(posts).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(seen).toEqual([{ type: 'hello', connectionId: 'connection-blank' }]);
  });

  test('posts worker appends and status updates to the owning session endpoints with machine auth', async () => {
    const posts: {
      method: string | undefined;
      path: string;
      authorization: string | null;
      body: unknown;
    }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      posts.push({
        method: init?.method,
        path: url.pathname,
        authorization: headers.get('authorization'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      if (url.pathname.endsWith('/append')) {
        return Response.json({
          sessionId: 'session-1',
          runEpoch: 1,
          accepted: 1,
          duplicates: 0,
          lastGlobalSeq: 1,
        });
      }
      return Response.json({
        session: {
          id: 'session-1',
          teamId: 'team-1',
          kind: 'worker',
          runtime: 'antigravity',
          runtimeSessionId: 'agy-native-1',
          machineId: 'machine-1',
          status: 'active',
          runEpoch: 1,
          nextGlobalSeq: 2,
          epochCursors: {},
          checkpointEveryRecords: 100,
          disposeAfterIdleMs: null,
          createdAt: 1,
          updatedAt: 2,
          closedAt: null,
        },
      });
    };
    const client = new MachineClient({
      serverUrl: 'http://server',
      getToken: () => 'machine-token',
      fetchImpl,
    });
    const append: StreamAppendRequest = {
      sessionId: 'session-1',
      runEpoch: 1,
      records: [{ oarSeq: 0, at: 1, kind: 'lifecycle', payload: { event: 'opened' } }],
    };
    const status: MachineOarSessionStatusBody = {
      sessionId: 'session-1',
      status: 'active',
      runEpoch: 1,
      runtimeSessionId: 'agy-native-1',
    };

    await client.appendOarSessionRecords('session-1', append);
    await client.reportOarSessionStatus('session-1', status);

    expect(posts).toEqual([
      {
        method: 'POST',
        path: '/api/machine/oar/sessions/session-1/append',
        authorization: 'Bearer machine-token',
        body: append,
      },
      {
        method: 'POST',
        path: '/api/machine/oar/sessions/session-1/status',
        authorization: 'Bearer machine-token',
        body: status,
      },
    ]);
  });
});

describe('OAR worker computer events', () => {
  const CALL: ComputerCall = {
    callId: 'c'.repeat(64),
    stepId: 'step-1',
    tool: 'shell',
    params: { command: 'ls' },
    deadlineAt: 9_000_000_000_000,
  };

  test('normalizes a computer frame and forwards it to the receiver', async () => {
    const seen: ComputerCall[] = [];
    const dispatcher = {
      enqueue: vi.fn(),
      input: vi.fn(),
      abort: vi.fn(),
      dispose: vi.fn(),
      stopTask: vi.fn(),
    };
    const handler = createOarWorkerStreamEventHandler({
      dispatcher,
      computer: {
        dispatch: (call) => {
          seen.push(call);
        },
      },
    });

    handler({ type: 'computer', call: { ...CALL, extra: 'stripped' } as ComputerCall });
    await flushMicrotasks();

    expect(seen).toEqual([CALL]);
    expect(dispatcher.enqueue).not.toHaveBeenCalled();
  });

  test('a malformed computer frame is reported and never dispatched', async () => {
    const seen: ComputerCall[] = [];
    const errors: unknown[] = [];
    const handler = createOarWorkerStreamEventHandler({
      dispatcher: {
        enqueue: vi.fn(),
        input: vi.fn(),
        abort: vi.fn(),
        dispose: vi.fn(),
        stopTask: vi.fn(),
      },
      computer: {
        dispatch: (call) => {
          seen.push(call);
        },
      },
      onError: (error) => errors.push(error),
    });

    handler({ type: 'computer', call: { callId: 'bad' } as ComputerCall });
    await flushMicrotasks();

    expect(seen).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(normalizeOarComputerCall(CALL)).toEqual(CALL);
  });

  test('without a receiver the stream answers computer calls as not delivered', async () => {
    const posts: MachineComputerFramesBody[] = [];
    let emitted = false;
    const client = {
      async stream(signal: AbortSignal, onEvent: (event: MachineStreamEvent) => void) {
        if (!emitted) {
          emitted = true;
          onEvent({ type: 'computer', call: CALL });
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      async appendOarSessionRecords() {
        throw new Error('unused');
      },
      async reportOarSessionStatus() {
        return {};
      },
      async computerFrames(
        _callId: string,
        body: MachineComputerFramesBody,
      ): Promise<MachineComputerFramesResponse> {
        posts.push(body);
        return { ok: true, cancelled: false };
      },
    };
    const handle = startOarWorkerMachineStream({
      client,
      signal: new AbortController().signal,
      sleep: async () => {},
      initialBackoffMs: 1,
      maxBackoffMs: 1,
      runSession: async () => ({ status: 'completed', runtimeSessionId: null, unackedRecords: [] }),
    });
    await vi.waitFor(() => {
      expect(posts).toHaveLength(1);
    });
    expect(posts[0]?.frames[0]).toMatchObject({ kind: 'error', delivery: 'not_delivered' });

    await handle.dispose();
  });
});

describe('OAR worker stream dispatcher', () => {
  test('calls the worker runner for oar.worker with append and reportStatus wired to the machine client boundary', async () => {
    const append = vi.fn(async (input: StreamAppendRequest) => ({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      accepted: input.records.length,
      duplicates: 0,
      lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
    }));
    const reportStatus = vi.fn(async (_input: MachineOarSessionStatusBody) => ({}));
    const runs: OarWorkerRunInput[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append,
      reportStatus,
      runSession: async (input, options) => {
        runs.push(input);
        await options.append({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          records: [{ oarSeq: 0, at: 1, kind: 'lifecycle', payload: { event: 'opened' } }],
        });
        await options.reportStatus({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          status: 'active',
        });
        return COMPLETED;
      },
    });
    const handler = createOarWorkerStreamEventHandler({ dispatcher });

    handler(DISPATCH);
    await dispatcher.dispose();

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      sessionId: DISPATCH.sessionId,
      prompt: DISPATCH.prompt,
      runEpoch: DISPATCH.runEpoch,
      clientMessageId: DISPATCH.clientMessageId,
    });
    expect(append).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runEpoch: 1,
      records: [{ oarSeq: 0, at: 1, kind: 'lifecycle', payload: { event: 'opened' } }],
    });
    expect(reportStatus).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runEpoch: 1,
      status: 'active',
    });
  });

  test('work held for a self-update drain starts on release and is dropped by abort', async () => {
    const started: string[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (input) => ({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({}),
      runSession: async (input) => {
        started.push(input.sessionId);
        return COMPLETED;
      },
    });
    dispatcher.holdNewWork();
    dispatcher.enqueue({ ...DISPATCH, sessionId: 'held-a' });
    dispatcher.enqueue({ ...DISPATCH, sessionId: 'held-b' });
    dispatcher.abort({ type: 'oar.worker.abort', sessionId: 'held-b', runEpoch: 1 });
    await flushMicrotasks();
    expect(started).toEqual([]);
    expect(dispatcher.inFlightCount).toBe(0);
    expect(dispatcher.heldSessions()).toEqual([
      { sessionId: 'held-a', runEpoch: 1, phase: 'opening' },
    ]);

    dispatcher.releaseHeldWork();
    await dispatcher.dispose();
    expect(started).toEqual(['held-a']);
  });

  test('an unexpected runner failure is terminally reported as failed instead of disappearing', async () => {
    const statuses: MachineOarSessionStatusBody[] = [];
    const errors: unknown[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (input) => ({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
      }),
      reportStatus: async (input) => {
        statuses.push(input);
      },
      onError: (error) => {
        errors.push(error);
      },
      runSession: async (_input, options) => {
        await options.reportStatus({ sessionId: 'session-1', runEpoch: 1, status: 'active' });
        throw new Error('adapter exploded');
      },
    });

    dispatcher.enqueue(DISPATCH);
    await dispatcher.dispose();

    expect(statuses).toEqual([
      { sessionId: 'session-1', runEpoch: 1, status: 'active' },
      { sessionId: 'session-1', runEpoch: 1, status: 'failed' },
    ]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('adapter exploded');
  });

  test('reports a returned failed run result through onError instead of dropping result.error', async () => {
    const errors: Array<{ error: unknown; sessionId: string }> = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async () => {
        throw new Error('append should not run');
      },
      reportStatus: async () => ({}),
      onError: (error, sessionId) => {
        errors.push({ error, sessionId });
      },
      runSession: async () => ({
        status: 'failed',
        error: 'host-tools bridge EINVAL',
        runtimeSessionId: null,
        unackedRecords: [],
      }),
    });

    dispatcher.enqueue(DISPATCH);
    await dispatcher.dispose();

    expect(errors).toHaveLength(1);
    expect(errors[0]?.sessionId).toBe('session-1');
    expect(errors[0]?.error).toBeInstanceOf(Error);
    expect(String(errors[0]?.error)).toContain('host-tools bridge EINVAL');
  });

  test('a typed session_closed rejection stops the local epoch once without onError', async () => {
    const rejection = Object.assign(new Error('machine api 409'), {
      status: 409,
      body: JSON.stringify({ code: 'session_closed' }),
    });
    const errors: unknown[] = [];
    let aborts = 0;
    let disposes = 0;
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (input) => ({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
      }),
      reportStatus: async () => {
        throw rejection;
      },
      onError: (error) => {
        errors.push(error);
      },
      runSession: async (_input, options) => {
        const control = options.control;
        if (control !== undefined) {
          control.attach({
            id: 'native-1',
            rawEvents: () => () => {},
            prompt: async () => ({ kind: 'accepted' }),
            deliver: async () => ({
              landed: 'prompted',
              inputId: 'in-1',
              result: { kind: 'accepted' },
            }),
            abort: async () => ({ kind: 'accepted' }),
            dispose: async () => {},
          });
          const abort = control.abort.bind(control);
          control.abort = () => {
            aborts += 1;
            return abort();
          };
          const dispose = control.dispose.bind(control);
          control.dispose = () => {
            disposes += 1;
            return dispose();
          };
        }
        await options.reportStatus({
          sessionId: 'session-1',
          status: 'active',
          runEpoch: 1,
        });
        await control?.terminal;
        return {
          status: 'failed',
          error: 'this session is closed',
          runtimeSessionId: null,
          unackedRecords: [],
        };
      },
    });

    dispatcher.enqueue(DISPATCH);
    await dispatcher.dispose();

    expect(aborts).toBe(1);
    expect(disposes).toBe(0);
    expect(errors).toEqual([]);
  });

  test('serializes the same session while isolating concurrent sessions without dropping dispatches', async () => {
    const starts: string[] = [];
    const completions: string[] = [];
    const gates = new Map<string, () => void>();
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (input) => ({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
      }),
      reportStatus: async () => ({}),
      runSession: (input) =>
        new Promise<OarWorkerRunResult>((resolve) => {
          starts.push(`${input.sessionId}:${input.runEpoch}`);
          gates.set(`${input.sessionId}:${input.runEpoch}`, () => {
            completions.push(`${input.sessionId}:${input.runEpoch}`);
            resolve(COMPLETED);
          });
        }),
    });
    const first = DISPATCH;
    const concurrent: MachineOarWorkerEvent = {
      ...DISPATCH,
      sessionId: 'session-2',
      clientMessageId: 'client-2',
    };
    const secondSameSession: MachineOarWorkerEvent = {
      ...DISPATCH,
      runEpoch: 2,
      clientMessageId: 'client-3',
    };

    dispatcher.enqueue(first);
    dispatcher.enqueue(concurrent);
    dispatcher.enqueue(secondSameSession);
    await flushMicrotasks();

    expect(starts).toEqual(['session-1:1', 'session-2:1']);
    gates.get('session-1:1')?.();
    await flushMicrotasks();
    expect(starts).toEqual(['session-1:1', 'session-2:1', 'session-1:2']);
    expect(completions).toEqual(['session-1:1']);

    gates.get('session-2:1')?.();
    gates.get('session-1:2')?.();
    await dispatcher.dispose();
    expect(completions).toEqual(['session-1:1', 'session-2:1', 'session-1:2']);
  });

  test('dispose waits for the in-flight worker cleanup instead of orphaning its session task', async () => {
    let releaseRun = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const cleaned: string[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (input) => ({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
      }),
      reportStatus: async () => ({}),
      runSession: async (input) => {
        try {
          await gate;
          return COMPLETED;
        } finally {
          cleaned.push(input.sessionId);
        }
      },
    });

    dispatcher.enqueue(DISPATCH);
    await flushMicrotasks();
    let disposeSettled = false;
    const disposing = dispatcher.dispose().then(() => {
      disposeSettled = true;
    });
    await flushMicrotasks();
    expect(disposeSettled).toBe(false);
    expect(cleaned).toEqual([]);

    releaseRun();
    await disposing;
    expect(disposeSettled).toBe(true);
    expect(cleaned).toEqual(['session-1']);
  });
});

describe('foreground machine authentication', () => {
  test('binds the stored pairing token to the device credential and opens the stream with a minted machine token', async () => {
    const home = testTempDir('oar-machine-auth-');
    const pairingToken = 'a'.repeat(64);
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: pairingToken, teamId: 'team-1', serverUrl: 'http://server' })}\n`,
    );
    const calls: string[] = [];
    const streamAuthorizations: Array<string | null> = [];
    let boundKey: string | undefined;
    let mintedToken = '';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (url.pathname === '/api/machine/credential/bind') {
        expect(headers.get('authorization')).toBe(`Bearer ${pairingToken}`);
        boundKey = body.devicePublicKey;
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/credential/challenge') {
        return Response.json({ challenge: 'challenge-1' });
      }
      if (url.pathname === '/api/machine/credential/token') {
        expect(body.machineId).toBe('machine-1');
        expect(body.challenge).toBe('challenge-1');
        expect(typeof body.signature).toBe('string');
        mintedToken = 'cmt1.machine-1.1.sig';
        return Response.json({ token: mintedToken, expiresInMs: 600_000 });
      }
      if (url.pathname === '/api/machine/presence') {
        expect(headers.get('authorization')).toBe(`Bearer ${mintedToken}`);
        expect(body.connectionId).toBe('connection-1');
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/stream') {
        streamAuthorizations.push(headers.get('authorization'));
        return new Response(
          sseBody([{ type: 'hello', connectionId: 'connection-1' }, { type: 'shutdown' }]),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          },
        );
      }
      throw new Error(`unexpected request ${url.pathname}`);
    };
    const logger = {
      raw: () => {},
      prefixed: () => {},
      supervisor: () => {},
      machine: () => {},
      step: () => {},
      workspace: () => {},
      recover: () => {},
      wake: () => {},
      mcp: () => {},
      skills: () => {},
      gate: () => {},
      trust: () => {},
    };
    const paths = statePaths(home, join(home, 'workspaces'));

    const runner = await connectOarMachineRunner({
      config: {
        serverUrl: 'http://server',
        name: 'runner-test',
        home,
        workspacesDir: paths.workspacesDir,
        foreground: true,
        skillsDir: join(home, 'skills'),
        hookTimeoutMs: 1_000,
      },
      paths,
      logger,
      signal: new AbortController().signal,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      machineTools: createMachineToolService({
        serverUrl: 'http://server',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      worker: { sleep: async () => {}, initialBackoffMs: 1, maxBackoffMs: 1 },
    });
    await runner.done;
    await runner.dispose();

    expect(boundKey).toBeTruthy();
    expect(mintedToken).toMatch(/^cmt1\./);
    expect(streamAuthorizations).toEqual([`Bearer ${mintedToken}`]);
    expect(calls.slice(0, 4)).toEqual([
      '/api/machine/credential/bind',
      '/api/machine/credential/challenge',
      '/api/machine/credential/token',
      '/api/machine/stream',
    ]);
    expect(
      calls.filter(
        (path) =>
          path !== '/api/machine/presence' &&
          path !== '/api/machine/apps' &&
          path !== '/api/machine/machine-1/worktrees',
      ),
    ).toEqual([
      '/api/machine/credential/bind',
      '/api/machine/credential/challenge',
      '/api/machine/credential/token',
      '/api/machine/stream',
    ]);
    expect(JSON.parse(readFileSync(join(home, 'machine.json'), 'utf8'))).not.toHaveProperty(
      'token',
    );
  });
});

describe('foreground OAR machine stream', () => {
  test('reconnects after a stream failure, handles hello/wake/shutdown, and runs the dispatched worker', async () => {
    const helloIds: string[] = [];
    const clipboardTexts: string[] = [];
    let wakes = 0;
    let shutdowns = 0;
    let attempts = 0;
    const runs: string[] = [];
    const appendCalls: StreamAppendRequest[] = [];
    const statusCalls: MachineOarSessionStatusBody[] = [];
    const client = {
      async stream(
        signal: AbortSignal,
        onEvent: (event: MachineStreamEvent) => void,
        onConnected?: () => void,
      ) {
        attempts += 1;
        if (attempts === 1) throw new TypeError('fetch failed');
        onConnected?.();
        onEvent({ type: 'hello', connectionId: 'connection-1' });
        onEvent({ type: 'computer.clipboard', text: 'copied-from-browser' });
        onEvent({ type: 'wake' });
        onEvent(DISPATCH);
        onEvent({ type: 'shutdown' });
        expect(signal.aborted).toBe(true);
      },
      async appendOarSessionRecords(_sessionId: string, input: StreamAppendRequest) {
        appendCalls.push(input);
        return {
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          accepted: input.records.length,
          duplicates: 0,
          lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
        };
      },
      async reportOarSessionStatus(_sessionId: string, input: MachineOarSessionStatusBody) {
        statusCalls.push(input);
        return {};
      },
    };

    const handle = startOarWorkerMachineStream({
      client,
      signal: new AbortController().signal,
      sleep: async () => {},
      initialBackoffMs: 1,
      maxBackoffMs: 1,
      onHello: (connectionId) => {
        helloIds.push(connectionId);
      },
      onComputerClipboard: (event) => {
        clipboardTexts.push(event.text);
      },
      onWake: () => {
        wakes += 1;
      },
      onShutdown: () => {
        shutdowns += 1;
      },
      runSession: async (input, options) => {
        runs.push(input.sessionId);
        await options.append({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          records: [{ oarSeq: 0, at: 1, kind: 'lifecycle', payload: { event: 'opened' } }],
        });
        await options.reportStatus({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          status: 'active',
        });
        return COMPLETED;
      },
    });

    await handle.done;

    expect(attempts).toBe(2);
    expect(helloIds).toEqual(['connection-1']);
    expect(clipboardTexts).toEqual(['copied-from-browser']);
    expect(wakes).toBe(1);
    expect(shutdowns).toBe(1);
    expect(runs).toEqual(['session-1']);
    expect(appendCalls).toEqual([
      {
        sessionId: 'session-1',
        runEpoch: 1,
        records: [{ oarSeq: 0, at: 1, kind: 'lifecycle', payload: { event: 'opened' } }],
      },
    ]);
    expect(statusCalls).toEqual([{ sessionId: 'session-1', runEpoch: 1, status: 'active' }]);
  });
});

describe('foreground OAR machine presence heartbeat', () => {
  test('sends periodic presence heartbeats on hello and reports offline on dispose', async () => {
    const home = testTempDir('oar-machine-presence-');
    const pairingToken = 'b'.repeat(64);
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: pairingToken, teamId: 'team-1', serverUrl: 'http://server' })}\n`,
    );
    const mintedToken = 'cmt1.machine-1.1.sig';
    const presenceCalls: Array<{ authorization: string | null; body: Record<string, unknown> }> =
      [];
    const offlineCalls: Array<{ authorization: string | null; body: Record<string, unknown> }> = [];
    let holdProbes = false;
    let signalProbeHeld = () => {};
    const probeHeld = new Promise<void>((resolve) => {
      signalProbeHeld = resolve;
    });
    let openProbeGate = () => {};
    const probeGate = new Promise<void>((resolve) => {
      openProbeGate = resolve;
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.pathname === '/api/machine/credential/bind') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/credential/challenge') {
        return Response.json({ challenge: 'challenge-1' });
      }
      if (url.pathname === '/api/machine/credential/token') {
        return Response.json({ token: mintedToken, expiresInMs: 600_000 });
      }
      if (url.pathname === '/api/machine/presence') {
        presenceCalls.push({ authorization: headers.get('authorization'), body });
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/offline') {
        offlineCalls.push({ authorization: headers.get('authorization'), body });
        return Response.json({ applied: true });
      }
      if (url.pathname === '/api/machine/stream') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(sseBody([{ type: 'hello', connectionId: 'connection-live' }])),
            );
            if (init?.signal?.aborted) {
              controller.close();
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.close();
                } catch {}
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    };

    const logger = {
      raw: () => {},
      prefixed: () => {},
      supervisor: () => {},
      machine: () => {},
      step: () => {},
      workspace: () => {},
      recover: () => {},
      wake: () => {},
      mcp: () => {},
      skills: () => {},
      gate: () => {},
      trust: () => {},
    };
    const paths = statePaths(home, join(home, 'workspaces'));

    const runner = await connectOarMachineRunner({
      config: {
        serverUrl: 'http://server',
        name: 'runner-test',
        home,
        workspacesDir: paths.workspacesDir,
        foreground: true,
        skillsDir: join(home, 'skills'),
        hookTimeoutMs: 1_000,
      },
      paths,
      logger,
      signal: new AbortController().signal,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => {
        if (!holdProbes) return {};
        signalProbeHeld();
        await probeGate;
        return {};
      },
      machineTools: createMachineToolService({
        serverUrl: 'http://server',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      presenceIntervalMs: 25,
      worker: { sleep: async () => {}, initialBackoffMs: 1, maxBackoffMs: 1 },
    });

    await vi.waitFor(
      () => {
        expect(presenceCalls.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 2_000, interval: 10 },
    );

    expect(presenceCalls[0]).toMatchObject({
      authorization: `Bearer ${mintedToken}`,
      body: { connectionId: 'connection-live', cliVersion: DAEMON_VERSION },
    });
    expect(presenceCalls[1]).toMatchObject({
      authorization: `Bearer ${mintedToken}`,
      body: { connectionId: 'connection-live', cliVersion: DAEMON_VERSION },
    });

    holdProbes = true;
    await probeHeld;
    await runner.dispose();
    const countAtDispose = presenceCalls.length;
    openProbeGate();
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));

    expect(presenceCalls.length).toBe(countAtDispose);
    expect(offlineCalls).toEqual([
      {
        authorization: `Bearer ${mintedToken}`,
        body: { connectionId: 'connection-live', reason: 'closed' },
      },
    ]);
  });

  test('s33: every literal in machineStreamEventSchema is handled by createOarWorkerStreamEventHandler and legacy steer/stop/task.stop are removed', () => {
    const literals = machineStreamEventSchema.options.map(
      (opt) => (opt.shape.type as { value: string }).value,
    );
    expect(literals).not.toContain('steer');
    expect(literals).not.toContain('stop');
    expect(literals).not.toContain('task.stop');

    const handled: string[] = [];
    const handler = createOarWorkerStreamEventHandler({
      dispatcher: {
        enqueue: () => {
          handled.push('oar.worker');
        },
        input: () => {
          handled.push('oar.worker.input');
        },
        abort: () => {
          handled.push('oar.worker.abort');
        },
        dispose: async () => {
          handled.push('oar.worker.dispose');
        },
        stopTask: () => {
          handled.push('oar.worker.stopTask');
        },
        control: async () => {
          handled.push('oar.worker.control');
        },
      },
      onHello: () => {
        handled.push('hello');
      },
      onWake: () => {
        handled.push('wake');
      },
      onShutdown: () => {
        handled.push('shutdown');
      },
      computer: {
        dispatch: () => {
          handled.push('computer');
        },
      },
      onComputerScreen: () => {
        handled.push('computer.screen');
      },
      onBrowserAction: () => {
        handled.push('browser.action');
      },
      onBrowserEnsure: () => {
        handled.push('browser.ensure');
      },
      onBrowserFileChooserRespond: () => {
        handled.push('browser.filechooser.respond');
      },
      onMachineTool: () => {
        handled.push('machine.tool');
      },
      onWorkspaceFileRead: () => {
        handled.push('workspace.file.read');
      },
      onAccountLoginStart: () => {
        handled.push('machine.account.login.start');
      },
      onWorkspaceTestMerge: () => {
        handled.push('workspace.test_merge');
      },
      onAccountLoginCode: () => {
        handled.push('machine.account.login.code');
      },
      onAccountLoginCancel: () => {
        handled.push('machine.account.login.cancel');
      },
      onRunnerUpdate: () => {
        handled.push('runner.update');
      },
      onRuntimeUpdate: () => {
        handled.push('runtime.update');
      },
      onRuntimeCheckUpdates: () => {
        handled.push('runtime.check-updates');
      },
      onRuntimeReconcile: () => {
        handled.push('runtime.reconcile');
      },
      onAcpAgentAdd: () => {
        handled.push('acp.agent.add');
      },
      onAcpAgentRemove: () => {
        handled.push('acp.agent.remove');
      },
      onDesktopInstall: () => {
        handled.push('machine.desktop.install');
      },
      onDesktopPermissionSettings: () => {
        handled.push('machine.desktop.permission_settings');
      },
      onDesktopStartDriver: () => {
        handled.push('machine.desktop.start_driver');
      },
      onOwnBrowserCheck: () => {
        handled.push('machine.own_browser.check');
      },
      onPtyOpen: () => {
        handled.push('machine.pty.open');
      },
      onPtyClose: () => {
        handled.push('machine.pty.close');
      },
      onSpeechModel: () => {
        handled.push('machine.speech_model');
      },
      onTranscribeOpen: () => {
        handled.push('machine.transcribe.open');
      },
      onModelCheck: () => {
        handled.push('machine.model.check');
      },
      onWorktreesRemove: () => {
        handled.push('machine.worktrees.remove');
      },
      onDiskCleanup: () => {
        handled.push('machine.disk.cleanup');
      },
      onAccountSetActive: () => {
        handled.push('machine.account.set_active');
      },
      onAccountPatch: () => {
        handled.push('machine.account.patch');
      },
      onAccountOrder: () => {
        handled.push('machine.account.order');
      },
      onAccountDelete: () => {
        handled.push('machine.account.delete');
      },
      onAccountRedeemLimitReset: () => {
        handled.push('machine.account.redeem_limit_reset');
      },
      onAccountRefreshQuota: () => {
        handled.push('machine.account.refresh_quota');
      },
      onAccountsRefresh: () => {
        handled.push('machine.accounts.refresh');
      },
      onAccountEnsureQuotaFresh: () => {
        handled.push('machine.account.ensure_quota_fresh');
      },
      onAccountSync: (event) => {
        handled.push(event.type);
      },
      onComputerClipboard: () => {
        handled.push('computer.clipboard');
      },
      onAppStart: (event) => {
        handled.push(event.type);
      },
      onAppStop: (event) => {
        handled.push(event.type);
      },
      onAppKeep: (event) => {
        handled.push(event.type);
      },
      onAppOutput: (event) => {
        handled.push(event.type);
      },
      onScriptWatchStart: (event) => {
        handled.push(event.type);
      },
      onScriptWatchStop: (event) => {
        handled.push(event.type);
      },
      onRepoint: (event) => {
        handled.push(event.type);
      },
    } as Parameters<typeof createOarWorkerStreamEventHandler>[0]);

    const samples: Record<string, MachineStreamEvent> = {
      wake: { type: 'wake' },
      'oar.worker': DISPATCH,
      'oar.worker.input': { type: 'oar.worker.input', sessionId: 's1', runEpoch: 1, text: 'hi' },
      'oar.worker.abort': { type: 'oar.worker.abort', sessionId: 's1', runEpoch: 1 },
      'oar.worker.dispose': { type: 'oar.worker.dispose', sessionId: 's1', runEpoch: 1 },
      'oar.worker.stopTask': {
        type: 'oar.worker.stopTask',
        sessionId: 's1',
        runEpoch: 1,
        taskId: 't1',
      },
      'oar.worker.control': {
        type: 'oar.worker.control',
        requestId: 'req-ctrl-1',
        sessionId: 's1',
        runEpoch: 1,
        payload: { action: 'contextBreakdown' },
      },
      hello: { type: 'hello', connectionId: 'c1' },
      shutdown: { type: 'shutdown' },
      'workspace.file.read': {
        type: 'workspace.file.read',
        requestId: '00000000-0000-4000-8000-000000000003',
        workspace: 'w'.repeat(40),
        path: 'a.txt',
      },
      'workspace.test_merge': {
        type: 'workspace.test_merge',
        requestId: '00000000-0000-4000-8000-000000000007',
        workspace: 'w'.repeat(40),
        baseBranch: 'main',
        source: { kind: 'origin' },
      },
      'machine.tool': {
        type: 'machine.tool',
        requestId: '00000000-0000-4000-8000-000000000004',
        tool: 'computer_action',
        args: {},
        scopeKey: 'scope-1',
      },
      'machine.account.login.start': {
        type: 'machine.account.login.start',
        loginId: 'log-1',
        vendor: 'claude',
      },
      'machine.account.login.code': {
        type: 'machine.account.login.code',
        loginId: 'log-1',
        code: '12345678',
      },
      'machine.account.login.cancel': { type: 'machine.account.login.cancel', loginId: 'log-1' },
      computer: {
        type: 'computer',
        call: {
          callId: 'c'.repeat(64),
          stepId: 'step-1',
          tool: 'shell',
          params: { command: 'ls' },
          deadlineAt: 9_000_000_000_000,
        },
      },
      'computer.screen': {
        type: 'computer.screen',
        channel: {
          id: 'ch-1',
          computerId: 'comp-1',
          surface: 'browser',
          kind: 'view',
          scopeKey: 'scope-1',
          generation: 1,
          expiresAt: 9_000_000_000_000,
          controlLeaseId: null,
          controlFence: 0,
        },
      },
      'browser.action': {
        type: 'browser.action',
        requestId: '00000000-0000-4000-8000-000000000005',
        scopeKey: 'scope-1',
        action: { action: 'reload' },
      },
      'browser.ensure': {
        type: 'browser.ensure',
        requestId: 'ensure-sample-1',
        scopeKey: 'browser:machine-m1',
      },
      'browser.filechooser.respond': {
        type: 'browser.filechooser.respond',
        requestId: 'fc-sample-1',
        scopeKey: 'scope-1',
        canceled: true,
        files: [],
      },
      'runtime.update': { type: 'runtime.update', runtime: 'claude-code' },
      'runtime.check-updates': { type: 'runtime.check-updates', runtime: 'claude-code' },
      'runtime.reconcile': {
        type: 'runtime.reconcile',
        desiredHarnessVersions: { antigravity: { version: '1.5.30' } },
      },
      'acp.agent.add': {
        type: 'acp.agent.add',
        agent: { id: 'dim-acp', name: 'Dim (ACP)', command: 'dima', args: ['acp'] },
      },
      'acp.agent.remove': { type: 'acp.agent.remove', agentId: 'dim-acp' },
      'machine.desktop.install': { type: 'machine.desktop.install' },
      'machine.desktop.permission_settings': {
        type: 'machine.desktop.permission_settings',
        permission: 'accessibility',
      },
      'machine.desktop.start_driver': {
        type: 'machine.desktop.start_driver',
      },
      'machine.own_browser.check': {
        type: 'machine.own_browser.check',
      },
      'machine.pty.open': {
        type: 'machine.pty.open',
        channel: {
          id: 'a'.repeat(64),
          machineId: 'm1',
          sessionKey: 'sess-1',
          cols: 80,
          rows: 24,
          warmIdleMs: 1000,
          expiresAt: 9_000_000_000_000,
        },
      },
      'machine.pty.close': { type: 'machine.pty.close', sessionKey: 'sess-1' },
      'machine.speech_model': {
        type: 'machine.speech_model',
        modelId: 'qwen3-asr-0.6b',
        action: 'install',
      },
      'machine.transcribe.open': {
        type: 'machine.transcribe.open',
        channel: {
          id: 'b'.repeat(64),
          machineId: 'm1',
          sampleRate: 16_000,
          channels: 1,
          hints: ['Cairn'],
          expiresAt: 9_000_000_000_000,
        },
      },
      'machine.model.check': {
        type: 'machine.model.check',
        requestId: 'req-model-check-0001',
        vendor: 'codebuddy',
        model: 'hy4flash',
      },
      'machine.account.set_active': {
        type: 'machine.account.set_active',
        vendor: 'claude',
        accountId: 'acc-1',
      },
      'machine.account.patch': {
        type: 'machine.account.patch',
        vendor: 'claude',
        accountId: 'acc-1',
        paused: true,
      },
      'machine.account.order': {
        type: 'machine.account.order',
        vendor: 'claude',
        accountIds: ['acc-1'],
      },
      'machine.account.delete': {
        type: 'machine.account.delete',
        vendor: 'claude',
        accountId: 'acc-1',
      },
      'machine.account.redeem_limit_reset': {
        type: 'machine.account.redeem_limit_reset',
        vendor: 'claude',
        accountId: 'acc-1',
        idempotencyKey: 'redeem-1',
      },
      'machine.account.refresh_quota': {
        type: 'machine.account.refresh_quota',
        vendor: 'antigravity',
        accountId: 'acc-1',
      },
      'machine.account.sync.prepare': {
        type: 'machine.account.sync.prepare',
        transferId: 'transfer_0123456789',
        vendor: 'devin',
      },
      'machine.account.sync.export': {
        type: 'machine.account.sync.export',
        transferId: 'transfer_0123456789',
        vendor: 'devin',
        accountId: 'acc-1',
        targetMachineId: 'm2',
        targetKey: 'K'.repeat(43),
      },
      'machine.account.sync.import': {
        type: 'machine.account.sync.import',
        transferId: 'transfer_0123456789',
        vendor: 'devin',
        accountId: 'acc-1',
        sealed: { v: 1, epk: 'E'.repeat(43), nonce: 'N'.repeat(16), ct: 'C'.repeat(32) },
      },
      'machine.account.sync.authorize.start': {
        type: 'machine.account.sync.authorize.start',
        authorizeId: 'authorize_0123456789',
        vendor: 'claude',
        accountId: 'acc-1',
      },
      'machine.account.sync.authorize.code': {
        type: 'machine.account.sync.authorize.code',
        authorizeId: 'authorize_0123456789',
        code: 'code-1',
      },
      'machine.account.sync.authorize.cancel': {
        type: 'machine.account.sync.authorize.cancel',
        authorizeId: 'authorize_0123456789',
      },
      'computer.clipboard': {
        type: 'computer.clipboard',
        text: 'hello',
      },
      'machine.accounts.refresh': { type: 'machine.accounts.refresh' },
      'machine.account.ensure_quota_fresh': {
        type: 'machine.account.ensure_quota_fresh',
        vendor: 'antigravity',
        trigger: 'panel_open',
        accountIds: ['acc-1'],
      },
      'machine.worktrees.remove': {
        type: 'machine.worktrees.remove',
        requestId: 'req_wt_remove_012345',
        worktreeId: 'wt-1',
      },
      'runner.update': {
        type: 'runner.update',
        targetVersion: '0.2.0',
        updatePolicy: 'drain',
        keepTerminals: true,
      },
      'machine.disk.cleanup': {
        type: 'machine.disk.cleanup',
        requestId: 'req_disk_clean_012345',
        groups: ['worktrees', 'logs'],
      },
      'machine.app.start': {
        type: 'machine.app.start',
        todoId: 't1',
        sessionId: 's1',
        startedAt: 1,
        app: { name: 'Shop', command: 'pnpm dev', cwd: '/w' },
      },
      'machine.app.stop': { type: 'machine.app.stop', todoId: 't1' },
      'machine.app.keep': { type: 'machine.app.keep', todoId: 't1' },
      'machine.app.output': {
        type: 'machine.app.output',
        requestId: 'req_app_output_012345',
        todoId: 't1',
      },
      'machine.watch.script.start': {
        type: 'machine.watch.script.start',
        watchId: 'watch-1',
        command: 'echo ok',
        intervalMs: 5_000,
        probeTimeoutMs: 5_000,
        deadlineAt: 9_000_000_000_000,
        maxConsecutiveErrors: 5,
      },
      'machine.watch.script.stop': {
        type: 'machine.watch.script.stop',
        watchId: 'watch-1',
      },
      'machine.repoint': {
        type: 'machine.repoint',
        serverUrl: 'https://new-server.example.test:8787',
        machineId: 'm-repoint-1',
        token: 'a'.repeat(64),
        teamId: 'team-1',
      },
    };

    for (const literal of literals) {
      const sample = samples[literal];
      expect(sample, `missing sample for literal ${literal}`).toBeDefined();
      handler(sample!);
    }

    for (const literal of literals) {
      expect(handled, `unhandled machineStreamEventSchema literal: ${literal}`).toContain(literal);
    }
  });

  test('s33: workspace.file.read posts file text', async () => {
    const home = testTempDir('s33-runner-frames');
    const paths = statePaths(home, join(home, 'workspaces'));
    const workRoot = testTempDir('s33-work-root');
    writeFileSync(join(workRoot, 'a.txt'), 'hello from s33\n', 'utf8');
    const wsFiles = createWorkspaceFileService({ keyPath: join(home, 'workspace-file.key') });
    const instance = wsFiles.bind(workRoot);
    expect(instance).not.toBeNull();

    writeFileSync(
      join(home, 'machine.json'),
      JSON.stringify({
        serverUrl: 'http://server',
        machineId: 'm-s33',
        token: 'b'.repeat(64),
        teamId: 'team-1',
      }),
      'utf8',
    );

    const posts: Array<{ path: string; body: unknown }> = [];
    const reqWs = '00000000-0000-4000-8000-000000000101';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/machine/credential/bind') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/credential/challenge') {
        return Response.json({ challenge: 'ch-s33' });
      }
      if (url.pathname === '/api/machine/credential/token') {
        return Response.json({ token: 'cmt1.m-s33.1.sig', expiresInMs: 600_000 });
      }
      if (url.pathname === '/api/machine/presence') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/offline') {
        return Response.json({ applied: true });
      }
      if (url.pathname === '/api/machine/stream') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                sseBody([
                  { type: 'hello', connectionId: 'conn-s33' },
                  {
                    type: 'workspace.file.read',
                    requestId: reqWs,
                    workspace: instance,
                    path: 'a.txt',
                  },
                ]),
              ),
            );
            if (init?.signal?.aborted) {
              controller.close();
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.close();
                } catch {}
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      posts.push({
        path: url.pathname,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({ ok: true, mode: 'host' });
    };

    const logger = {
      raw: () => {},
      prefixed: () => {},
      supervisor: () => {},
      machine: () => {},
      step: () => {},
      workspace: () => {},
      recover: () => {},
      wake: () => {},
      mcp: () => {},
      skills: () => {},
      gate: () => {},
      trust: () => {},
    };

    const controller = new AbortController();
    const runner = await connectOarMachineRunner({
      config: {
        serverUrl: 'http://server',
        name: 'runner-s33',
        home,
        workspacesDir: paths.workspacesDir,
        foreground: true,
        skillsDir: join(home, 'skills'),
        hookTimeoutMs: 1_000,
      },
      paths,
      logger,
      signal: controller.signal,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      machineTools: createMachineToolService({
        serverUrl: 'http://server',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      presenceIntervalMs: 60_000,
      worker: { sleep: async () => {}, initialBackoffMs: 1, maxBackoffMs: 1 },
    });

    try {
      await vi.waitFor(
        () => {
          expect(posts.some((p) => p.path === `/api/machine/workspace-file/${reqWs}`)).toBe(true);
        },
        { timeout: 3_000, interval: 20 },
      );

      const wsPost = posts.find((p) => p.path === `/api/machine/workspace-file/${reqWs}`);
      expect(wsPost?.body).toEqual({
        connectionId: 'conn-s33',
        result: { status: 'ok', text: 'hello from s33\n' },
      });
    } finally {
      controller.abort();
      await runner.dispose();
    }
  });

  test('dispose drains active OAR workers before closing machineTools', async () => {
    const home = testTempDir('s171-runner-drain');
    const paths = statePaths(home, join(home, 'workspaces'));
    writeFileSync(
      join(home, 'machine.json'),
      JSON.stringify({
        serverUrl: 'http://server',
        machineId: 'm-drain',
        token: 'c'.repeat(64),
        teamId: 'team-1',
      }),
      'utf8',
    );

    const events: string[] = [];
    let releaseWorker!: () => void;
    const workerStarted = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let markWorkerStarted!: () => void;
    const workerRunning = new Promise<void>((resolve) => {
      markWorkerStarted = resolve;
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/machine/credential/bind') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/credential/challenge') {
        return Response.json({ challenge: 'ch-drain' });
      }
      if (url.pathname === '/api/machine/credential/token') {
        return Response.json({
          token: ['cmt1', 'm-drain', '1', 'sig'].join('.'),
          expiresInMs: 600_000,
        });
      }
      if (url.pathname === '/api/machine/presence') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/offline') {
        return Response.json({ applied: true });
      }
      if (url.pathname === '/api/machine/stream') {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(
              encoder.encode(
                sseBody([
                  { type: 'hello', connectionId: 'conn-drain' },
                  { ...DISPATCH, sessionId: 'sess-drain' },
                ]),
              ),
            );
            init?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  ctrl.close();
                } catch {}
              },
              { once: true },
            );
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return Response.json({ ok: true, mode: 'host' });
    };

    const logger = {
      raw: () => {},
      prefixed: () => {},
      supervisor: () => {},
      machine: () => {},
      step: () => {},
      workspace: () => {},
      recover: () => {},
      wake: () => {},
      mcp: () => {},
      skills: () => {},
      gate: () => {},
      trust: () => {},
    };

    const controller = new AbortController();
    const baseTools = createMachineToolService({
      serverUrl: 'http://server',
      profilesRoot: join(home, 'browser-profiles'),
    });
    const runner = await connectOarMachineRunner({
      config: {
        serverUrl: 'http://server',
        name: 'runner-drain',
        home,
        workspacesDir: paths.workspacesDir,
        foreground: true,
        skillsDir: join(home, 'skills'),
        hookTimeoutMs: 1_000,
      },
      paths,
      logger,
      signal: controller.signal,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      machineTools: {
        ...baseTools,
        close: async () => {
          events.push('machineTools.close');
          await baseTools.close?.();
        },
      },
      fetchImpl,
      presenceIntervalMs: 60_000,
      worker: {
        sleep: async () => {},
        initialBackoffMs: 1,
        maxBackoffMs: 1,
        runSession: async () => {
          events.push('worker.start');
          markWorkerStarted();
          await workerStarted;
          events.push('worker.done');
          return COMPLETED;
        },
      },
    });

    await workerRunning;
    controller.abort();
    const disposePromise = runner.dispose();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(events).toEqual(['worker.start']);
    releaseWorker();
    await disposePromise;
    expect(events).toEqual(['worker.start', 'worker.done', 'machineTools.close']);
  });

  test('control refuses sideQuestion for acp runtime with ok false', async () => {
    const results: Array<{ sessionId: string; body: unknown }> = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      runSession: async () => COMPLETED,
      append: async () => ({
        sessionId: 's-acp-side',
        runEpoch: 1,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({}),
      reportControlResult: async (sessionId, body) => {
        results.push({ sessionId, body });
      },
    });
    await dispatcher.control({
      type: 'oar.worker.control',
      sessionId: 's-acp-side',
      requestId: 'req-acp-side',
      runEpoch: 1,
      runtime: 'acp',
      payload: { action: 'sideQuestion', question: 'status?' },
    });
    expect(results).toEqual([
      {
        sessionId: 's-acp-side',
        body: {
          requestId: 'req-acp-side',
          runEpoch: 1,
          ok: false,
          error: 'runtime acp does not support sideQuestion',
        },
      },
    ]);
  });
});
