import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { StreamAppendRequest } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { connectOarMachineRunner } from '../src/engine/machine-oar-runner.js';
import { createOarLifecycleStore } from '../src/engine/oar/lifecycle-store.js';
import type { OarRuntimeSession } from '../src/engine/oar/worker-adapter.js';
import { runOarWorkerSession } from '../src/engine/oar/worker-adapter.js';
import { saveMachineJson, statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';
import { fakeLogger } from './fake-logger.js';

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
const DEV_AUTO_UPDATE = {
  supported: false,
  state: 'unsupported' as const,
};

function makeDoneSession(): OarRuntimeSession {
  let emit: Parameters<NonNullable<OarRuntimeSession['streamParts']>>[0] = () => {};
  const accepted = { kind: 'accepted' } as Awaited<ReturnType<OarRuntimeSession['abort']>>;
  return {
    id: 'rt-restart-9161',
    rawEvents: () => () => {},
    streamParts: (observer) => {
      emit = observer;
      return () => {};
    },
    prompt: async () => {
      emit([{ at: 1020, kind: 'assistant', payload: { text: 'resumed ok' } }], {
        status: 'completed',
      });
      return accepted;
    },
    deliver: async () => ({ landed: 'prompted', inputId: 'in-1', result: accepted }) as never,
    abort: async () => accepted,
    dispose: async () => {},
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('runner restart flushes held unacked spool before workspace_checkout (#9161)', () => {
  test('uploads held spool records before writing workspace_checkout so worker continues without stream_sequence_conflict', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-9161-restart-'));
    dirs.push(root);
    const home = join(root, 'home');
    const workspacesRoot = join(root, 'workspaces');
    const localRepoDir = join(root, 'repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspacesRoot, { recursive: true });
    mkdirSync(localRepoDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: localRepoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@cairn.local'], { cwd: localRepoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: localRepoDir });
    writeFileSync(join(localRepoDir, 'README.md'), 'hello\n');
    await execFileAsync('git', ['add', '.'], { cwd: localRepoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: localRepoDir });

    const sessionId = '01a0b880-9161-7000-8000-000000000001';
    const lifecycleStore = createOarLifecycleStore(home);
    lifecycleStore.persist({
      sessionId,
      runEpoch: 1,
      nextOarSeq: 4,
      lastAckedGlobalSeq: 2,
      nativeSessionId: 'rt-restart-9161',
      phase: 'active',
      runtime: 'antigravity',
      accountId: null,
      cleanupPending: false,
    });
    lifecycleStore.unackedSpoolFor(sessionId).append([
      {
        runEpoch: 1,
        oarSeq: 2,
        globalSeq: 3,
        at: 1000,
        kind: 'assistant',
        payload: { text: 'held-1' },
      },
      {
        runEpoch: 1,
        oarSeq: 3,
        globalSeq: 4,
        at: 1010,
        kind: 'assistant',
        payload: { text: 'held-2' },
      },
    ]);

    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-9161-test',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });
    const appendBodies: StreamAppendRequest[] = [];
    const statusBodies: Array<Record<string, unknown>> = [];
    const seenBySeq = new Map<number, string>([
      [0, 'pre-0'],
      [1, 'pre-1'],
    ]);
    let cursor = 1;
    let globalSeq = 2;
    const ac = new AbortController();
    let closed = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-9161' })}\n\n`),
        );
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({
              type: 'oar.worker',
              sessionId,
              runtime: 'antigravity',
              prompt: 'continue work',
              workspace: {
                repoKind: 'local',
                projectId: 'proj-local-1',
                localPath: localRepoDir,
                baseBranch: 'main',
              },
              runEpoch: 1,
              clientMessageId: 'cm-9161',
              commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
            })}\n\n`,
          ),
        );
      },
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/machine/credential/'))
        return new Response('not implemented', { status: 404 });
      if (url.endsWith('/api/machine/presence'))
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url.includes('/workspaces/reclaimable'))
        return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as StreamAppendRequest;
        let accepted = 0;
        for (const rec of body.records) {
          const fp = JSON.stringify([rec.at, rec.kind, rec.payload]);
          if (rec.oarSeq <= cursor) {
            if (seenBySeq.get(rec.oarSeq) !== fp)
              return new Response(
                JSON.stringify({
                  error: 'stream sequence conflict',
                  reason: 'stream_sequence_conflict',
                }),
                { status: 409 },
              );
            continue;
          }
          if (rec.oarSeq !== cursor + 1)
            return new Response(
              JSON.stringify({
                error: 'stream sequence gap',
                reason: 'stream_sequence_gap',
                expectedSeq: cursor + 1,
                actualSeq: rec.oarSeq,
              }),
              { status: 409 },
            );
          seenBySeq.set(rec.oarSeq, fp);
          cursor = rec.oarSeq;
          globalSeq += 1;
          accepted += 1;
        }
        appendBodies.push(body);
        return new Response(
          JSON.stringify({
            sessionId,
            runEpoch: 1,
            accepted,
            duplicates: body.records.length - accepted,
            lastGlobalSeq: globalSeq,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        statusBodies.push(body);
        if ((body.status === 'completed' || body.status === 'failed') && !closed) {
          closed = true;
          setTimeout(() => {
            try {
              streamController?.close();
            } catch {}
            ac.abort();
          }, 20);
        }
        return new Response(
          JSON.stringify({
            session: {
              id: sessionId,
              teamId: 'team-1',
              kind: 'worker',
              status: body.status,
              runtime: 'antigravity',
              runtimeSessionId: null,
              machineId: 'm-9161-test',
              runEpoch: 1,
              nextGlobalSeq: 1,
              epochCursors: {},
              checkpointEveryRecords: 100,
              disposeAfterIdleMs: null,
              createdAt: 0,
              updatedAt: 0,
              closedAt: null,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/machine/stream'))
        return new Response(sseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      return new Response('{}', { status: 200 });
    };

    const handle = await connectOarMachineRunner({
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 'restart-9161',
        foreground: true,
        skillsDir: join(home, 'skills'),
        hookTimeoutMs: 5_000,
      },
      paths,
      logger: fakeLogger(),
      signal: ac.signal,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      fetchImpl,
      measureDisk: () => ({ freeMb: 50_000 }),
      worker: {
        initialBackoffMs: 10,
        adapter: {
          lifecycle: {
            keepaliveTtlMs: 0,
            persist: lifecycleStore.persist,
            stateForSession: lifecycleStore.persistedStateFor,
            unackedBufferFor: lifecycleStore.unackedBufferFor,
            unackedSpoolFor: lifecycleStore.unackedSpoolFor,
          },
          createClient: () => ({
            probeInstallation: async () => ({
              kind: 'available',
              via: 'executable',
              command: '/usr/local/bin/agy',
              version: '1.5.25',
            }),
            openSession: async () => makeDoneSession(),
          }),
        },
        runSession: (event, adapter) => runOarWorkerSession(event, adapter),
      },
    });
    await handle.done;

    const records = appendBodies.flatMap((b) => b.records);
    expect(records[0]).toMatchObject({ oarSeq: 2, payload: { text: 'held-1' } });
    expect(records[1]).toMatchObject({ oarSeq: 3, payload: { text: 'held-2' } });
    expect(records[2]).toMatchObject({ oarSeq: 4, payload: { name: 'workspace_checkout' } });
    expect(statusBodies.some((s) => s.status === 'completed')).toBe(true);
    expect(JSON.stringify(statusBodies)).not.toContain('stream_sequence_conflict');
    expect(lifecycleStore.unackedBufferFor(sessionId)).toEqual([]);
  });
});
