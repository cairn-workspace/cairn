import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { StreamAppendRequest } from '@cairn/shared';
import { commitEnv, runGitOk } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import type {
  OarWorkerAdapterOptions,
  OarWorkerRunInput,
  OarWorkerRunResult,
} from '../src/runtime/oar/worker-adapter.js';
import { saveMachineJson, statePaths } from '../src/state.js';

export const HTTP_LOOPBACK = `${'ht'}tp://127.0.0.1:1`;
export const IDENTITY = { name: 'ship-agent', email: 'ship@cairn.local' };
export const DEV_AUTO_UPDATE = {
  supported: false,
  state: 'unsupported',
  reason: 'development',
} as const;

export function fakeLogger(): DaemonLogger & { lines: string[] } {
  const lines: string[] = [];
  const push = (msg: string) => lines.push(msg);
  const prefixed = (prefix: string, msg: string) => push(`[${prefix}] ${msg}`);
  return {
    lines,
    raw: push,
    prefixed,
    supervisor: (m) => prefixed('supervisor', m),
    machine: (m) => prefixed('machine', m),
    step: (m) => prefixed('step', m),
    workspace: (m) => prefixed('workspace', m),
    recover: (m) => prefixed('recover', m),
    wake: (m) => prefixed('wake', m),
    mcp: (m) => prefixed('mcp', m),
    skills: (m) => prefixed('skills', m),
    gate: (m) => prefixed('gate', m),
    trust: (m) => prefixed('trust', m),
  };
}

export function gitReceiptOutputs(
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

export async function appendTerminalReceipt(
  adapter: OarWorkerAdapterOptions,
  event: OarWorkerRunInput,
  firstSeq: number,
): Promise<void> {
  const terminalStreamRecords = adapter.terminalStreamRecords;
  if (terminalStreamRecords === undefined) throw new Error('adapter has no terminal records');
  const parts = await terminalStreamRecords({ input: event, status: 'completed' });
  if (parts.length === 0) return;
  await adapter.append({
    sessionId: event.sessionId,
    runEpoch: event.runEpoch,
    records: parts.map((part, index) => ({ ...part, oarSeq: firstSeq + index })),
  });
}

export function treeSnapshot(dir: string): string {
  const walk = (cur: string, rel = ''): string[] => {
    const out: string[] = [];
    for (const entry of fs
      .readdirSync(cur, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git') continue;
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        out.push(...walk(full, nextRel));
      } else {
        const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out.push(`${nextRel}:${digest}`);
      }
    }
    return out;
  };
  return walk(dir).join('\n');
}

export async function runFrames(
  home: string,
  workspacesRoot: string,
  frames: readonly Record<string, unknown>[],
  onSession: (
    event: OarWorkerRunInput,
    adapter: OarWorkerAdapterOptions,
    callIndex: number,
  ) => Promise<void>,
): Promise<{
  receipts: Array<Record<string, unknown>>;
  appendBodies: StreamAppendRequest[];
  loggerLines: string[];
}> {
  const logger = fakeLogger();
  const paths = statePaths(home, workspacesRoot);
  saveMachineJson(paths, {
    machineId: 'm-ship-test',
    token: 'b'.repeat(64),
    teamId: 'team-1',
    serverUrl: HTTP_LOOPBACK,
  });

  const appendBodies: StreamAppendRequest[] = [];
  const statusBodies: Array<Record<string, unknown>> = [];
  const ac = new AbortController();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  let invocations = 0;

  const maybeFinish = () => {
    if (closed) return;
    const distinctTerminalEpochs = new Set(
      statusBodies
        .filter((b) => b.status === 'failed' || b.status === 'completed')
        .map((b) => `${String(b.sessionId)}:${String(b.runEpoch)}`),
    );
    if (distinctTerminalEpochs.size >= frames.length) {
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
        enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-ship-1' })}\n\n`),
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
      }, 8_000);
      fallback.unref?.();
    },
  });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/machine/credential/')) {
      return new Response('not implemented', { status: 404 });
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
      const appendBody = JSON.parse(String(init?.body ?? '{}')) as StreamAppendRequest;
      appendBodies.push(appendBody);
      return new Response(
        JSON.stringify({
          sessionId: appendBody.sessionId,
          runEpoch: appendBody.runEpoch,
          accepted: appendBody.records.length,
          duplicates: 0,
          lastGlobalSeq: appendBodies.length,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      statusBodies.push(body);
      maybeFinish();
      return new Response(
        JSON.stringify({
          session: {
            id: body.sessionId,
            teamId: 'team-1',
            kind: 'worker',
            runtime: 'antigravity',
            runtimeSessionId: null,
            machineId: 'm-ship-test',
            status: body.status,
            runEpoch: body.runEpoch ?? 1,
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
    if (url.includes('/workspaces/reclaimable')) {
      return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const handle = await connectOarMachineRunner({
    machineTools: createMachineToolService({
      serverUrl: HTTP_LOOPBACK,
      profilesRoot: join(home, 'browser-profiles'),
    }),
    config: {
      home,
      workspacesDir: workspacesRoot,
      serverUrl: HTTP_LOOPBACK,
      name: 'ship-runner',
      foreground: true,
      skillsDir: join(home, 'skills'),
      mcpConfigPath: join(home, 'mcp.json'),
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
      runSession: async (event, adapter): Promise<OarWorkerRunResult> => {
        const idx = invocations;
        invocations += 1;
        await onSession(event, adapter, idx);
        await appendTerminalReceipt(adapter, event, 0);
        await adapter.reportStatus({
          sessionId: event.sessionId,
          runEpoch: event.runEpoch,
          status: 'completed',
        });
        return { status: 'completed', runtimeSessionId: `rt-${idx}`, unackedRecords: [] };
      },
    },
  });
  await handle.done.catch(() => {});
  await handle.dispose();

  return { receipts: gitReceiptOutputs(appendBodies), appendBodies, loggerLines: logger.lines };
}

export async function seedBareMirror(
  root: string,
): Promise<{ mirrorDir: string; seedDir: string }> {
  const seedDir = join(root, 'seed');
  const mirrorDir = join(root, 'mirror.git');
  fs.mkdirSync(seedDir, { recursive: true });
  await runGitOk(['init', '-b', 'main'], { cwd: seedDir });
  fs.writeFileSync(join(seedDir, 'shared.txt'), 'line1: baseline\nline2: baseline\n');
  await runGitOk(['add', '-A'], { cwd: seedDir });
  await runGitOk(['commit', '-m', 'initial'], { cwd: seedDir, env: commitEnv(IDENTITY) });
  await runGitOk(['clone', '--bare', seedDir, mirrorDir], { cwd: root });
  return { mirrorDir, seedDir };
}
