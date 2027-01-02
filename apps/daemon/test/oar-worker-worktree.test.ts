import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { StreamAppendRequest } from '@cairn/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { connectOarMachineRunner } from '../src/engine/machine-oar-runner.js';
import { createOarLifecycleStore } from '../src/engine/oar/lifecycle-store.js';
import {
  type OarRuntimeSession,
  type OarWorkerAdapterOptions,
  type OarWorkerRunInput,
  type OarWorkerRunResult,
  runOarWorkerSession,
} from '../src/engine/oar/worker-adapter.js';
import { saveMachineJson, statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';
import { commitEnv, runGit } from '../src/workspace/git/index.js';
import { WorkspaceManager } from '../src/workspace/index.js';
import { fakeLogger } from './fake-logger.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

let tmpRoot: string;
let home: string;
let workspacesRoot: string;
let localRepoDir: string;
let logger: ReturnType<typeof fakeLogger>;

async function seedLocalRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# local project\n');
  writeFileSync(join(dir, '.gitignore'), '.env\n');
  writeFileSync(join(dir, '.worktreeinclude'), '.env\n');
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'initial commit'], { cwd: dir, env: commitEnv(IDENTITY) });
  writeFileSync(join(dir, '.env'), 'API_MODE=local-worktree-test\n');
}

function doneSession(): OarRuntimeSession {
  let emit: Parameters<NonNullable<OarRuntimeSession['streamParts']>>[0] = () => {};
  const accepted = { kind: 'accepted' } as Awaited<ReturnType<OarRuntimeSession['abort']>>;
  return {
    id: 'native-7475',
    rawEvents: () => () => {},
    streamParts: (observer) => {
      emit = observer;
      return () => {};
    },
    prompt: async () => {
      emit([{ at: 1, kind: 'assistant', payload: { text: 'session says done' } }], {
        status: 'completed',
      });
      return accepted;
    },
    deliver: async () => ({ landed: 'prompted', inputId: 'i', result: accepted }) as never,
    abort: async () => accepted,
    dispose: async () => {},
  };
}

function gitReceiptOutputs(
  appendBodies: readonly StreamAppendRequest[],
): Array<Record<string, unknown>> {
  return appendBodies.flatMap((body) =>
    body.records.flatMap((record) => {
      if (record.kind !== 'tool' || typeof record.payload !== 'object' || record.payload === null) {
        return [];
      }
      const payload = record.payload as { type?: unknown; output?: unknown };
      if (
        payload.type !== 'git_receipt' ||
        typeof payload.output !== 'object' ||
        payload.output === null
      ) {
        return [];
      }
      return [payload.output as Record<string, unknown>];
    }),
  );
}

function localWorkspaceFrame(sessionId: string, prompt: string): Record<string, unknown> {
  return {
    type: 'oar.worker',
    sessionId,
    runtime: 'antigravity',
    prompt,
    workspace: {
      repoKind: 'local',
      projectId: 'proj-local-1',
      localPath: localRepoDir,
      baseBranch: 'main',
    },
    runEpoch: 1,
    clientMessageId: `cm-${sessionId}`,
    commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
  };
}

/** Mirrors the adapter contract: terminal records are appended before the terminal status. */
async function appendTerminalReceipt(
  adapter: OarWorkerAdapterOptions,
  event: OarWorkerRunInput,
  firstSeq: number,
): Promise<void> {
  const parts = await adapter.terminalStreamRecords!({ input: event, status: 'completed' });
  if (parts.length === 0) return;
  await adapter.append({
    sessionId: event.sessionId,
    runEpoch: event.runEpoch,
    records: parts.map((part, index) => ({ ...part, oarSeq: firstSeq + index })),
  });
}

async function runFramesThroughRunner(
  frames: readonly Record<string, unknown>[],
  opts: {
    expectInvocations: number;
    expectFailedStatusCount?: number;
    expectTerminalStatusCount?: number;
    /** Records the server already holds for the epoch (a re-delivered epoch): drives conflict/gap answers. */
    preexistingRecords?: number;
    runSession?: (
      event: OarWorkerRunInput,
      adapter: OarWorkerAdapterOptions,
    ) => Promise<OarWorkerRunResult>;
  },
): Promise<{
  receivedEvents: OarWorkerRunInput[];
  statusBodies: Array<Record<string, unknown>>;
  appendBodies: StreamAppendRequest[];
}> {
  const paths = statePaths(home, workspacesRoot);
  saveMachineJson(paths, {
    machineId: 'm-worktree-test',
    token: 'a'.repeat(64),
    teamId: 'team-1',
    serverUrl: 'http://127.0.0.1:1',
  });

  const receivedEvents: OarWorkerRunInput[] = [];
  const statusBodies: Array<Record<string, unknown>> = [];
  const appendBodies: StreamAppendRequest[] = [];
  const ac = new AbortController();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  const maybeFinish = () => {
    if (closed) return;
    const failedCount = statusBodies.filter((b) => b.status === 'failed').length;
    const terminalCount = statusBodies.filter(
      (b) => b.status === 'failed' || b.status === 'completed',
    ).length;
    const neededFailures = opts.expectFailedStatusCount ?? 0;
    const neededTerminal = opts.expectTerminalStatusCount ?? 0;
    if (
      receivedEvents.length >= opts.expectInvocations &&
      failedCount >= neededFailures &&
      terminalCount >= neededTerminal
    ) {
      closed = true;
      setTimeout(() => {
        try {
          streamController?.close();
        } catch {}
        ac.abort();
      }, 20);
    }
  };

  const sseBody = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-wt-1' })}\n\n`),
      );
      for (const frame of frames) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
      }
      const fallback = setTimeout(() => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
          ac.abort();
        }
      }, 15_000);
      fallback.unref?.();
    },
  });

  let nextExpectedSeq = opts.preexistingRecords;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/machine/credential/')) {
      return new Response('not implemented', { status: 404 });
    }
    if (url.endsWith('/api/machine/presence')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes('/workspaces/reclaimable')) {
      return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
      const appendBody = JSON.parse(String(init?.body ?? '{}')) as StreamAppendRequest;
      const held = nextExpectedSeq;
      const firstSeq = appendBody.records[0]?.oarSeq ?? 0;
      if (held !== undefined && firstSeq < held) {
        return new Response(
          JSON.stringify({ error: 'stream sequence conflict', reason: 'stream_sequence_conflict' }),
          { status: 409 },
        );
      }
      if (held !== undefined && firstSeq > held) {
        return new Response(
          JSON.stringify({
            error: 'stream sequence gap',
            reason: 'stream_sequence_gap',
            expectedSeq: held,
            actualSeq: firstSeq,
          }),
          { status: 409 },
        );
      }
      if (nextExpectedSeq !== undefined) {
        nextExpectedSeq += appendBody.records.length;
      }
      appendBodies.push(appendBody);
      return new Response(
        JSON.stringify({
          sessionId: 'ok',
          runEpoch: 1,
          accepted: 1,
          duplicates: 0,
          lastGlobalSeq: 1,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
      statusBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      maybeFinish();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          session: {
            id: body.sessionId,
            teamId: 'team-1',
            kind: 'worker',
            runtime: 'antigravity',
            runtimeSessionId: null,
            machineId: 'm-worktree-test',
            status: body.status,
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
    if (url.endsWith('/api/machine/stream')) {
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/api/machine/offline')) {
      return new Response(JSON.stringify({ applied: true }), { status: 200 });
    }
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
      name: 'wt-runner',
      foreground: true,
      skillsDir: join(home, 'skills'),
      hookTimeoutMs: 5_000,
    },
    paths,
    logger,
    signal: ac.signal,
    release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
    probeCapabilities: async () => ({}),
    fetchImpl,
    measureDisk: () => ({ freeMb: 50_000 }),
    worker: {
      initialBackoffMs: 10,
      maxBackoffMs: 20,
      runSession: async (event, adapter) => {
        receivedEvents.push(event);
        if (opts.runSession !== undefined) {
          const result = await opts.runSession(event, adapter);
          maybeFinish();
          return result;
        }
        maybeFinish();
        return {
          status: 'completed',
          runtimeSessionId: `rt-${event.sessionId}`,
          unackedRecords: [],
        };
      },
    },
  });

  await handle.done.catch(() => {});
  await handle.dispose();
  return { receivedEvents, statusBodies, appendBodies };
}

beforeEach(async () => {
  stubOutInheritedGitConfig();
  tmpRoot = testTempDir('oar-worker-wt-');
  home = join(tmpRoot, 'home');
  workspacesRoot = join(home, 'workspaces');
  localRepoDir = join(tmpRoot, 'local-repo');
  mkdirSync(workspacesRoot, { recursive: true });
  logger = fakeLogger();
  await seedLocalRepo(localRepoDir);
});

describe('OAR worker runner worktree preparation', () => {
  test('creates distinct worktrees on cairn/task-<sessionId>, copies .worktreeinclude, leaves primary repo untouched, and reuses worktree on same sessionId', async () => {
    const headBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })).stdout.trim();
    const statusBefore = (await runGit(['status', '--porcelain'], { cwd: localRepoDir })).stdout;

    const sessionA = '01a0b880-1111-7000-8000-000000000001';
    const sessionB = '01a0b880-2222-7000-8000-000000000002';

    const { receivedEvents } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: sessionA,
          runtime: 'antigravity',
          prompt: 'Task A',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-local-1',
            localPath: localRepoDir,
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: 'cm-a-1',
        },
        {
          type: 'oar.worker',
          sessionId: sessionB,
          runtime: 'antigravity',
          prompt: 'Task B',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-local-1',
            localPath: localRepoDir,
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: 'cm-b-1',
        },
        {
          type: 'oar.worker',
          sessionId: sessionA,
          runtime: 'antigravity',
          prompt: 'Steer task A',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-local-1',
            localPath: localRepoDir,
            baseBranch: 'main',
          },
          runEpoch: 2,
          clientMessageId: 'cm-a-2',
        },
      ],
      { expectInvocations: 3 },
    );

    expect(receivedEvents).toHaveLength(3);
    const eventA1 = receivedEvents.find((e) => e.sessionId === sessionA && e.runEpoch === 1);
    const eventA2 = receivedEvents.find((e) => e.sessionId === sessionA && e.runEpoch === 2);
    const eventB1 = receivedEvents.find((e) => e.sessionId === sessionB && e.runEpoch === 1);
    expect(eventA1).toBeDefined();
    expect(eventA2).toBeDefined();
    expect(eventB1).toBeDefined();

    const cwdA = eventA1?.cwd;
    const cwdB = eventB1?.cwd;
    expect(typeof cwdA).toBe('string');
    expect(typeof cwdB).toBe('string');
    expect(cwdA).not.toBe(cwdB);
    expect(cwdA).not.toBe(localRepoDir);
    expect(cwdB).not.toBe(localRepoDir);
    expect(resolve(cwdA as string).startsWith(resolve(workspacesRoot))).toBe(true);
    expect(resolve(cwdB as string).startsWith(resolve(workspacesRoot))).toBe(true);

    // Same sessionId follow-up reuses the exact same worktree directory
    expect(eventA2?.cwd).toBe(cwdA);

    // Received events carry resolved cwd and no workspace field
    for (const ev of receivedEvents) {
      expect('workspace' in ev).toBe(false);
    }

    // Each worktree is checked out on cairn/task-<sessionId> and received .env from .worktreeinclude
    const branchA = (
      await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: cwdA as string })
    ).stdout.trim();
    const branchB = (
      await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: cwdB as string })
    ).stdout.trim();
    expect(branchA).toBe(`cairn/task-${sessionA}`);
    expect(branchB).toBe(`cairn/task-${sessionB}`);

    expect(readFileSync(join(cwdA as string, '.env'), 'utf8')).toBe(
      'API_MODE=local-worktree-test\n',
    );
    expect(readFileSync(join(cwdB as string, '.env'), 'utf8')).toBe(
      'API_MODE=local-worktree-test\n',
    );

    // Primary repo HEAD and git status are completely unchanged
    const headAfter = (await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })).stdout.trim();
    const statusAfter = (await runGit(['status', '--porcelain'], { cwd: localRepoDir })).stdout;
    expect(headAfter).toBe(headBefore);
    expect(statusAfter).toBe(statusBefore);
  });

  test('creates per-session scratch directories and cannot be redirected by a wire-supplied cwd', async () => {
    const noRepoSession = '01a0b880-3333-7000-8000-000000000003';
    const explicitSession = '01a0b880-4444-7000-8000-000000000004';

    const { receivedEvents } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: noRepoSession,
          runtime: 'antigravity',
          prompt: 'No repo task',
          runEpoch: 1,
          clientMessageId: 'cm-norepo-1',
        },
        {
          type: 'oar.worker',
          sessionId: explicitSession,
          runtime: 'antigravity',
          prompt: 'Explicit cwd task',
          cwd: '/some/path',
          runEpoch: 1,
          clientMessageId: 'cm-explicit-1',
        },
      ],
      { expectInvocations: 2 },
    );

    const noRepoEvent = receivedEvents.find((e) => e.sessionId === noRepoSession);
    const explicitEvent = receivedEvents.find((e) => e.sessionId === explicitSession);

    const expectedSessionDir = join(workspacesRoot, noRepoSession);
    expect(noRepoEvent?.cwd).toBe(expectedSessionDir);
    expect(existsSync(expectedSessionDir)).toBe(true);
    expect('workspace' in (noRepoEvent ?? {})).toBe(false);

    const expectedExplicitDir = join(workspacesRoot, explicitSession);
    expect(explicitEvent?.cwd).toBe(expectedExplicitDir);
    expect(explicitEvent?.cwd).not.toBe('/some/path');
    expect(existsSync(expectedExplicitDir)).toBe(true);
    expect('workspace' in (explicitEvent ?? {})).toBe(false);
  });

  test('reports status failed and never invokes runSession when workspace.localPath does not exist', async () => {
    const missingSession = '01a0b880-5555-7000-8000-000000000005';
    const missingRepoPath = join(tmpRoot, 'does-not-exist-repo');

    const { receivedEvents, statusBodies, appendBodies } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: missingSession,
          runtime: 'antigravity',
          prompt: 'Missing local repo task',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-missing',
            localPath: missingRepoPath,
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: 'cm-missing-1',
        },
      ],
      { expectInvocations: 0, expectFailedStatusCount: 1 },
    );

    expect(receivedEvents).toHaveLength(0);
    expect(statusBodies.some((b) => b.sessionId === missingSession && b.status === 'failed')).toBe(
      true,
    );
    const receipt = gitReceiptOutputs(appendBodies).find(
      (entry) => entry.branch === `cairn/task-${missingSession}`,
    );
    expect(receipt).toMatchObject({
      headSha: null,
      ahead: 0,
      files: [],
      pushed: false,
      reason: 'repo_missing',
    });
  });

  test('records the repo_missing receipt at the next free oarSeq when the re-delivered epoch already holds records', async () => {
    const missingSession = '01a0b880-5555-7000-8000-000000000015';
    const { appendBodies } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: missingSession,
          runtime: 'antigravity',
          prompt: 'Re-delivered task',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-missing',
            localPath: join(tmpRoot, 'does-not-exist-repo'),
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: 'cm-missing-redelivered',
        },
      ],
      { expectInvocations: 0, expectFailedStatusCount: 1, preexistingRecords: 4 },
    );

    const appended = appendBodies.flatMap((body) => body.records);
    expect(appended).toHaveLength(3);
    expect(appended[0]).toMatchObject({
      oarSeq: 4,
      kind: 'tool',
      payload: {
        name: 'workspace_checkout',
        output: {
          branch: `cairn/task-${missingSession}`,
          baseBranch: 'main',
          cwd: null,
          status: 'failed',
        },
      },
    });
    expect(appended[1]?.oarSeq).toBe(5);
    expect(appended[2]).toMatchObject({ oarSeq: 6, kind: 'error' });
    expect(gitReceiptOutputs(appendBodies)[0]).toMatchObject({
      reason: 'repo_missing',
      pushed: false,
    });
  });

  test.each([
    { name: 'opens', open: true },
    { name: 'fails to open', open: false },
  ])('a session that $name goes on after the checkout record', async ({ open }) => {
    const sessionId = `01a0b880-7475-7000-8000-00000000000${open ? 1 : 2}`;
    const { appendBodies, statusBodies } = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Say done')],
      {
        expectInvocations: 1,
        expectTerminalStatusCount: 1,
        preexistingRecords: 0,
        runSession: (
          event,
          { inputs: _inputs, control: _control, lifecycle: _lifecycle, ...adapter },
        ) =>
          runOarWorkerSession(event, {
            ...adapter,
            createClient: () => ({
              probeInstallation: async () => ({
                kind: 'available',
                via: 'executable',
                command: '/usr/local/bin/agy',
                version: '1.5.25',
              }),
              openSession: async () => {
                if (!open) throw new Error('native open refused');
                return doneSession();
              },
            }),
          }),
      },
    );

    const records = appendBodies.flatMap((body) => body.records);
    expect(records[0]?.payload).toMatchObject({ name: 'workspace_checkout' });
    expect(records.length).toBeGreaterThan(1);
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));
    expect(JSON.stringify(records)).toContain(open ? 'session says done' : 'native open refused');
    expect(JSON.stringify(statusBodies)).not.toContain('stream_sequence_conflict');
  });

  test('a session that continues its epoch after a restart leaves the next number to the records it held', async () => {
    const sessionId = '01a0b880-7475-7000-8000-000000000003';
    createOarLifecycleStore(home).persist({
      sessionId,
      nativeSessionId: 'native-held',
      runEpoch: 1,
      lastAckedGlobalSeq: 4,
      nextOarSeq: 4,
    });
    const { appendBodies, receivedEvents } = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Go on')],
      { expectInvocations: 1, preexistingRecords: 4 },
    );

    expect(receivedEvents).toHaveLength(1);
    expect(JSON.stringify(appendBodies)).not.toContain('workspace_checkout');
  });

  test('a resumed session on a new runEpoch that reuses its existing worktree skips emitting workspace_checkout again', async () => {
    const sessionId = '01a0b880-7475-7000-8000-000000000009';
    const first = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Start round 1')],
      { expectInvocations: 1, preexistingRecords: 0 },
    );
    expect(JSON.stringify(first.appendBodies)).toContain('workspace_checkout');

    const secondFrame = {
      ...localWorkspaceFrame(sessionId, 'Resume round 2'),
      runEpoch: 2,
    };
    const second = await runFramesThroughRunner([secondFrame], {
      expectInvocations: 1,
      preexistingRecords: 1,
    });
    expect(second.receivedEvents).toHaveLength(1);
    expect(JSON.stringify(second.appendBodies)).not.toContain('workspace_checkout');
  });

  test('pushes a worker-created commit to the owner repo and appends a git receipt before the terminal status', async () => {
    const sessionId = '01a0b880-6666-7000-8000-000000000006';
    const branch = `cairn/task-${sessionId}`;
    const headBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })).stdout.trim();
    const statusBefore = (await runGit(['status', '--porcelain'], { cwd: localRepoDir })).stdout;
    let workerHead = '';

    const { appendBodies, statusBodies } = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Commit an existing file\nwith details')],
      {
        expectInvocations: 1,
        expectTerminalStatusCount: 1,
        runSession: async (event, adapter) => {
          const cwd = event.cwd as string;
          writeFileSync(join(cwd, 'worker-created.txt'), 'created by worker\n');
          await runGit(['add', 'worker-created.txt'], { cwd });
          await runGit(['commit', '-m', 'worker commit'], { cwd, env: commitEnv(IDENTITY) });
          workerHead = (await runGit(['rev-parse', 'HEAD'], { cwd })).stdout.trim();
          await adapter.append({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            records: [{ oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'done' } }],
          });
          await appendTerminalReceipt(adapter, event, 1);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    );

    expect(statusBodies).toContainEqual(
      expect.objectContaining({ sessionId, status: 'completed' }),
    );
    const receipt = gitReceiptOutputs(appendBodies).find((entry) => entry.branch === branch);
    expect(receipt).toMatchObject({
      branch,
      headSha: workerHead,
      ahead: 1,
      files: ['worker-created.txt'],
      pushed: true,
      reason: null,
    });
    const allRecords = appendBodies.flatMap((body) => body.records);
    const checkoutRecord = allRecords.find((record) => {
      if (record.kind !== 'tool' || typeof record.payload !== 'object' || record.payload === null) {
        return false;
      }
      return (record.payload as { name?: unknown }).name === 'workspace_checkout';
    });
    expect(checkoutRecord).toMatchObject({
      oarSeq: 0,
      kind: 'tool',
      payload: {
        name: 'workspace_checkout',
        output: {
          branch,
          baseBranch: 'main',
          status: 'ok',
          reason: null,
        },
      },
    });
    const receiptRecord = allRecords.find((record) => {
      if (record.kind !== 'tool' || typeof record.payload !== 'object' || record.payload === null) {
        return false;
      }
      const payload = record.payload as { name?: unknown; output?: unknown };
      if (payload.name !== 'git_receipt') return false;
      const output = payload.output;
      return (
        typeof output === 'object' &&
        output !== null &&
        (output as { branch?: unknown }).branch === branch
      );
    });
    expect(receiptRecord?.oarSeq).toBe(1);

    const ownerBranchHead = (
      await runGit(['rev-parse', `refs/heads/${branch}`], { cwd: localRepoDir })
    ).stdout.trim();
    expect(ownerBranchHead).toBe(workerHead);
    expect(
      (await runGit(['diff', '--name-only', `main...${branch}`], { cwd: localRepoDir })).stdout
        .trim()
        .split('\n'),
    ).toEqual(['worker-created.txt']);
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })).stdout.trim()).toBe(
      headBefore,
    );
    expect((await runGit(['status', '--porcelain'], { cwd: localRepoDir })).stdout).toBe(
      statusBefore,
    );
    expect((await runGit(['branch', '--show-current'], { cwd: localRepoDir })).stdout.trim()).toBe(
      'main',
    );
  });

  test('commits uncommitted worker output with the first prompt line and Cairn identity, then pushes it', async () => {
    const sessionId = '01a0b880-7777-7000-8000-000000000007';
    const branch = `cairn/task-${sessionId}`;

    const { appendBodies } = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Add generated output\nPlease verify it carefully.')],
      {
        expectInvocations: 1,
        expectTerminalStatusCount: 1,
        runSession: async (event, adapter) => {
          writeFileSync(join(event.cwd as string, 'generated.txt'), 'uncommitted output\n');
          await appendTerminalReceipt(adapter, event, 0);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    );

    const receipt = gitReceiptOutputs(appendBodies).find((entry) => entry.branch === branch);
    expect(receipt).toMatchObject({
      branch,
      ahead: 1,
      files: ['generated.txt'],
      pushed: true,
      reason: null,
    });
    expect(typeof receipt?.headSha).toBe('string');
    expect(
      (await runGit(['log', '-1', '--format=%s', branch], { cwd: localRepoDir })).stdout.trim(),
    ).toBe('Add generated output');
    expect(
      (
        await runGit(['log', '-1', '--format=%an <%ae>', branch], { cwd: localRepoDir })
      ).stdout.trim(),
    ).toBe('Owner <cairn@localhost>');
  });

  test('never commits a .worktreeinclude copy that the owner repo does not gitignore', async () => {
    const sessionId = '01a0b880-7777-7000-8000-000000000017';
    const branch = `cairn/task-${sessionId}`;
    writeFileSync(join(localRepoDir, '.gitignore'), '');
    await runGit(['add', '.gitignore'], { cwd: localRepoDir });
    await runGit(['commit', '-m', 'stop ignoring .env'], {
      cwd: localRepoDir,
      env: commitEnv(IDENTITY),
    });

    const { appendBodies } = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Add work file')],
      {
        expectInvocations: 1,
        expectTerminalStatusCount: 1,
        runSession: async (event, adapter) => {
          writeFileSync(join(event.cwd as string, 'work.txt'), 'real work\n');
          await appendTerminalReceipt(adapter, event, 0);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
          });
          return { status: 'completed', runtimeSessionId: null, unackedRecords: [] };
        },
      },
    );

    const receipt = gitReceiptOutputs(appendBodies).find((entry) => entry.branch === branch);
    expect(receipt).toMatchObject({ pushed: true, files: ['work.txt'] });
    const tree = (await runGit(['ls-tree', '-r', '--name-only', branch], { cwd: localRepoDir }))
      .stdout;
    expect(tree.split('\n')).not.toContain('.env');
  });

  test('records a no-changes receipt without pushing a branch when the worker changed nothing', async () => {
    const sessionId = '01a0b880-8888-7000-8000-000000000008';
    const branch = `cairn/task-${sessionId}`;
    const headBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })).stdout.trim();

    const { appendBodies } = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Inspect only')],
      {
        expectInvocations: 1,
        expectTerminalStatusCount: 1,
        runSession: async (event, adapter) => {
          await appendTerminalReceipt(adapter, event, 0);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    );

    const receipt = gitReceiptOutputs(appendBodies).find((entry) => entry.branch === branch);
    expect(receipt).toMatchObject({
      branch,
      headSha: headBefore,
      ahead: 0,
      files: [],
      pushed: false,
      reason: 'no_changes',
    });
    const ownerRef = await runGit(['show-ref', '--verify', `refs/heads/${branch}`], {
      cwd: localRepoDir,
    });
    expect(ownerRef.code).not.toBe(0);
  });

  test('never force-pushes over a same-name owner branch and receipts the refusal', async () => {
    const sessionId = '01a0b880-9999-7000-8000-000000000009';
    const branch = `cairn/task-${sessionId}`;
    let collisionHead = '';

    const { appendBodies } = await runFramesThroughRunner(
      [localWorkspaceFrame(sessionId, 'Write output despite a branch collision')],
      {
        expectInvocations: 1,
        expectTerminalStatusCount: 1,
        runSession: async (event, adapter) => {
          writeFileSync(join(event.cwd as string, 'worker-output.txt'), 'worker output\n');
          await runGit(['checkout', '-b', branch], { cwd: localRepoDir });
          writeFileSync(join(localRepoDir, 'collision.txt'), 'unrelated owner branch\n');
          await runGit(['add', 'collision.txt'], { cwd: localRepoDir });
          await runGit(['commit', '-m', 'unrelated owner branch'], {
            cwd: localRepoDir,
            env: commitEnv(IDENTITY),
          });
          collisionHead = (
            await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })
          ).stdout.trim();
          await runGit(['checkout', 'main'], { cwd: localRepoDir });
          await appendTerminalReceipt(adapter, event, 0);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    );

    const receipt = gitReceiptOutputs(appendBodies).find((entry) => entry.branch === branch);
    expect(receipt).toMatchObject({
      branch,
      ahead: 1,
      files: ['worker-output.txt'],
      pushed: false,
      reason: 'push_refused',
    });
    expect((await runGit(['rev-parse', branch], { cwd: localRepoDir })).stdout.trim()).toBe(
      collisionHead,
    );
    expect((await runGit(['branch', '--show-current'], { cwd: localRepoDir })).stdout.trim()).toBe(
      'main',
    );
  });

  test('keeps a project-less scratch session without a git receipt', async () => {
    const sessionId = '01a0b880-aaaa-7000-8000-000000000010';
    let resolvedCwd = '';

    const { appendBodies, receivedEvents } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId,
          runtime: 'antigravity',
          prompt: 'Scratch task',
          runEpoch: 1,
          clientMessageId: `cm-${sessionId}`,
        },
      ],
      {
        expectInvocations: 1,
        expectTerminalStatusCount: 1,
        runSession: async (event, adapter) => {
          resolvedCwd = event.cwd as string;
          await appendTerminalReceipt(adapter, event, 0);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    );

    const scratchDir = join(workspacesRoot, sessionId);
    expect(receivedEvents[0]?.cwd).toBe(scratchDir);
    expect(resolvedCwd).toBe(scratchDir);
    expect(receivedEvents[0]?.appendSystemPrompt).toContain('.cairn-scratch-session');
    expect(receivedEvents[0]?.appendSystemPrompt).toContain('no usable repository');
    expect(gitReceiptOutputs(appendBodies)).toEqual([]);
  });

  test('tasks of a project without a repository share one lasting folder', async () => {
    const first = '01a0b880-aaaa-7000-8000-000000000020';
    const second = '01a0b880-aaaa-7000-8000-000000000021';
    const older = '01a0b880-aaaa-7000-8000-000000000022';
    const projectFolder = '01a0b880-dddd-7000-8000-000000000001';
    const olderDir = new WorkspaceManager({ logger: fakeLogger() }).prepareScratch(
      workspacesRoot,
      older,
    );
    const frame = (sessionId: string) => ({
      type: 'oar.worker',
      sessionId,
      runtime: 'antigravity',
      prompt: 'Write the weekly report',
      projectFolder,
      runEpoch: 1,
      clientMessageId: `cm-${sessionId}`,
    });
    const seen: Record<string, string[]> = {};
    const { receivedEvents } = await runFramesThroughRunner(
      [frame(first), frame(second), frame(older)],
      {
        expectInvocations: 3,
        expectTerminalStatusCount: 3,
        runSession: async (event, adapter) => {
          seen[event.sessionId] = readdirSync(event.cwd as string);
          writeFileSync(join(event.cwd as string, `${event.sessionId}.md`), 'draft\n');
          await appendTerminalReceipt(adapter, event, 0);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    );
    const of = (id: string) => receivedEvents.find((event) => event.sessionId === id);
    const folder = of(first)?.cwd as string;
    expect(folder.endsWith(join('projects', projectFolder))).toBe(true);
    expect(folder.startsWith(workspacesRoot)).toBe(false);
    expect(of(second)?.cwd).toBe(folder);
    expect(of(first)?.appendSystemPrompt).toContain("project's own folder");
    expect(readdirSync(folder).sort()).toEqual([`${first}.md`, `${second}.md`]);
    expect(of(older)?.cwd).toBe(olderDir);
  });

  test('prepares github workspaces on cairn/task-<sessionId>, pushes distinct task branches without force to the remote, records git receipts, and refuses unreachable remotes without falling back to scratch', async () => {
    const bareRemoteDir = join(tmpRoot, 'github-mirror.git');
    await runGit(['clone', '--bare', localRepoDir, bareRemoteDir]);
    await runGit(['config', 'daemon.receivepack', 'true'], { cwd: bareRemoteDir });

    const sessionGhA = '01a0b880-bbbb-7000-8000-000000000011';
    const sessionGhB = '01a0b880-cccc-7000-8000-000000000012';
    const branchA = `cairn/task-${sessionGhA}`;
    const branchB = `cairn/task-${sessionGhB}`;

    const { appendBodies, statusBodies, receivedEvents } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: sessionGhA,
          runtime: 'pi',
          prompt: 'Implement github feature A',
          workspace: {
            repoKind: 'github',
            projectId: 'proj-gh-1',
            cloneUrl: bareRemoteDir,
            baseBranch: null,
          },
          runEpoch: 1,
          clientMessageId: `cm-${sessionGhA}`,
          commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
        },
        {
          type: 'oar.worker',
          sessionId: sessionGhB,
          runtime: 'pi',
          prompt: 'Append note B to README',
          workspace: {
            repoKind: 'github',
            projectId: 'proj-gh-1',
            cloneUrl: bareRemoteDir,
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: `cm-${sessionGhB}`,
          commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
        },
      ],
      {
        expectInvocations: 2,
        expectTerminalStatusCount: 2,
        runSession: async (event, adapter) => {
          const cwd = event.cwd as string;
          if (event.sessionId === sessionGhA) {
            writeFileSync(join(cwd, 'feature-a.ts'), 'export const a = 1;\n');
          } else {
            // Even if the worker switches to a custom local branch inside its worktree,
            // HEAD is still pushed to cairn/task-<sessionId>.
            await runGit(['checkout', '-b', 'cairn/task-custom-slug'], { cwd });
            writeFileSync(join(cwd, 'README.md'), '# local project\nJourney note B\n');
            await runGit(['add', 'README.md'], { cwd });
            await runGit(['commit', '-m', 'note B'], { cwd, env: commitEnv(IDENTITY) });
          }
          await appendTerminalReceipt(adapter, event, 0);
          await adapter.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    );

    expect(receivedEvents).toHaveLength(2);
    for (const ev of receivedEvents) {
      expect(existsSync(join(ev.cwd as string, '.git'))).toBe(true);
      expect(existsSync(join(ev.cwd as string, '.cairn-scratch-session'))).toBe(false);
      expect(ev.appendSystemPrompt).toContain(ev.cwd as string);
      expect(ev.appendSystemPrompt).toContain(`cairn/task-${ev.sessionId}`);
    }
    expect(statusBodies).toContainEqual(
      expect.objectContaining({ sessionId: sessionGhA, status: 'completed' }),
    );
    expect(statusBodies).toContainEqual(
      expect.objectContaining({ sessionId: sessionGhB, status: 'completed' }),
    );

    const receipts = gitReceiptOutputs(appendBodies);
    const receiptA = receipts.find((r) => r.branch === branchA);
    const receiptB = receipts.find((r) => r.branch === branchB);
    expect(receiptA).toMatchObject({
      branch: branchA,
      ahead: 1,
      files: ['feature-a.ts'],
      pushed: true,
      reason: null,
    });
    expect(receiptB).toMatchObject({
      branch: branchB,
      ahead: 1,
      files: ['README.md'],
      pushed: true,
      reason: null,
    });
    expect(receiptA?.headSha).not.toBe(receiptB?.headSha);

    const mirrorShaA = (
      await runGit(['rev-parse', `refs/heads/${branchA}`], { cwd: bareRemoteDir })
    ).stdout.trim();
    const mirrorShaB = (
      await runGit(['rev-parse', `refs/heads/${branchB}`], { cwd: bareRemoteDir })
    ).stdout.trim();
    expect(mirrorShaA).toBe(receiptA?.headSha);
    expect(mirrorShaB).toBe(receiptB?.headSha);

    // Unreachable github remote fails with repo_missing receipt and never invokes runSession
    const missingGhSession = '01a0b880-dddd-7000-8000-000000000013';
    const missingRun = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: missingGhSession,
          runtime: 'pi',
          prompt: 'Should fail prepare cleanly',
          workspace: {
            repoKind: 'github',
            projectId: 'proj-gh-missing',
            cloneUrl: join(tmpRoot, 'nonexistent-remote.git'),
            baseBranch: null,
          },
          runEpoch: 1,
          clientMessageId: `cm-${missingGhSession}`,
        },
      ],
      { expectInvocations: 0, expectFailedStatusCount: 1 },
    );
    expect(missingRun.receivedEvents).toHaveLength(0);
    expect(existsSync(join(workspacesRoot, missingGhSession, '.cairn-scratch-session'))).toBe(
      false,
    );
    expect(gitReceiptOutputs(missingRun.appendBodies)[0]).toMatchObject({
      branch: `cairn/task-${missingGhSession}`,
      pushed: false,
      reason: 'repo_missing',
    });
  });
});
