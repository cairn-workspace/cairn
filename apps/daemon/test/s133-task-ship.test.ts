import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StreamAppendRequest } from '@cairn/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { commitEnv, runGit, runGitOk } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import type {
  OarWorkerAdapterOptions,
  OarWorkerRunInput,
  OarWorkerRunResult,
} from '../src/runtime/oar/worker-adapter.js';
import { saveMachineJson, statePaths } from '../src/state.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const HTTP_LOOPBACK = `${'ht'}tp://127.0.0.1:1`;
const IDENTITY = { name: 'ship-agent', email: 'ship@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

function fakeLogger(): DaemonLogger & { lines: string[] } {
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

function treeSnapshot(dir: string): string {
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

async function runFrames(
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
    freeDiskMb: () => 50_000,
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

async function seedBareMirror(root: string): Promise<{ mirrorDir: string; seedDir: string }> {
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

describe('s133: runner task ship landing (github mirror, conflict rebase, push rejected, local clean/dirty, custom branch)', () => {
  beforeEach(() => {
    stubOutInheritedGitConfig();
  });

  function makeDirs() {
    const tmpRoot = testTempDir('s133-ship-');
    const home = join(tmpRoot, 'home');
    const workspacesRoot = join(tmpRoot, 'workspaces');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspacesRoot, { recursive: true });
    return { tmpRoot, home, workspacesRoot };
  }

  test('github project ships to mirror base branch and records ship.state=shipped on receipt', async () => {
    const { tmpRoot, home, workspacesRoot } = makeDirs();
    const { mirrorDir } = await seedBareMirror(tmpRoot);
    const sid = 'sess_gh_ship_00000001';
    const workspace = {
      repoKind: 'github',
      projectId: 'proj-gh-1',
      cloneUrl: mirrorDir,
      baseBranch: 'main',
    };

    const { receipts } = await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Add feature file',
          workspace,
          runEpoch: 1,
          clientMessageId: 'cm-1',
          commitIdentity: IDENTITY,
        },
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Ship to main',
          workspace,
          runEpoch: 2,
          clientMessageId: 'ship-1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_gh_1', targetBranch: 'main', customInstruction: false },
        },
      ],
      async (event) => {
        if (event.runEpoch === 1) {
          fs.writeFileSync(join(event.cwd!, 'feature.txt'), 'shipped feature\n');
        } else {
          await runGitOk(['fetch', 'origin'], { cwd: event.cwd! });
          await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], {
            cwd: event.cwd!,
          });
        }
      },
    );

    const shipReceipt = receipts.at(-1) as {
      pushed?: boolean;
      ship?: { state?: string; target?: string; headSha?: string };
    };
    const mirrorMain = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });
    expect(shipReceipt?.pushed).toBe(true);
    expect(shipReceipt?.ship?.state).toBe('shipped');
    expect(shipReceipt?.ship?.target).toBe('main');
    expect(shipReceipt?.ship?.headSha).toBe(mirrorMain);
    const featureContent = await runGitOk(['show', `${mirrorMain}:feature.txt`], {
      cwd: mirrorDir,
    });
    expect(featureContent).toBe('shipped feature');
  });

  test('base advanced with conflicting edit -> agent rebases, resolves keeping both intents, and ships cleanly without push_refused', async () => {
    const { tmpRoot, home, workspacesRoot } = makeDirs();
    const { mirrorDir, seedDir } = await seedBareMirror(tmpRoot);
    const sid = 'sess_gh_conflict_0001';
    const workspace = {
      repoKind: 'github',
      projectId: 'proj-gh-2',
      cloneUrl: mirrorDir,
      baseBranch: 'main',
    };

    const { receipts } = await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Edit shared.txt on task branch',
          workspace,
          runEpoch: 1,
          clientMessageId: 'cm-c1',
          commitIdentity: IDENTITY,
        },
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Ship with rebase conflict resolution',
          workspace,
          runEpoch: 2,
          clientMessageId: 'ship-c1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_gh_conflict', targetBranch: 'main', customInstruction: false },
        },
      ],
      async (event) => {
        if (event.runEpoch === 1) {
          fs.writeFileSync(join(event.cwd!, 'shared.txt'), 'line1: baseline\nline2: task-change\n');
          await runGitOk(['add', 'shared.txt'], { cwd: event.cwd! });
          await runGitOk(['commit', '-m', 'task edit'], {
            cwd: event.cwd!,
            env: commitEnv(IDENTITY),
          });
          // Advance mirror's main with a conflicting edit on line2
          await runGitOk(['remote', 'add', 'mirror', mirrorDir], { cwd: seedDir });
          fs.writeFileSync(
            join(seedDir, 'shared.txt'),
            'line1: main-advance\nline2: main-change\n',
          );
          await runGitOk(['add', 'shared.txt'], { cwd: seedDir });
          await runGitOk(['commit', '-m', 'concurrent main edit'], {
            cwd: seedDir,
            env: commitEnv(IDENTITY),
          });
          await runGitOk(['push', 'mirror', 'HEAD:refs/heads/main'], { cwd: seedDir });
        } else {
          await runGitOk(['fetch', 'origin'], { cwd: event.cwd! });
          const rebase = await runGit(['rebase', 'origin/main'], {
            cwd: event.cwd!,
            env: commitEnv(IDENTITY),
          });
          expect(rebase.code).not.toBe(0);
          // Agent resolves conflict keeping both intents
          fs.writeFileSync(
            join(event.cwd!, 'shared.txt'),
            'line1: main-advance\nline2: main-change + task-change\n',
          );
          await runGitOk(['add', 'shared.txt'], { cwd: event.cwd! });
          await runGitOk(['rebase', '--continue'], {
            cwd: event.cwd!,
            env: { ...commitEnv(IDENTITY), GIT_EDITOR: 'true' },
          });
          await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], {
            cwd: event.cwd!,
          });
        }
      },
    );

    const shipReceipt = receipts.at(-1) as {
      pushed?: boolean;
      reason?: string | null;
      ship?: { state?: string; target?: string; headSha?: string };
    };
    const mirrorMain = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });
    expect(shipReceipt?.pushed).toBe(true);
    expect(shipReceipt?.reason).toBeNull();
    expect(shipReceipt?.ship?.state).toBe('shipped');
    expect(shipReceipt?.ship?.target).toBe('main');
    expect(shipReceipt?.ship?.headSha).toBe(mirrorMain);
    const resolved = await runGitOk(['show', `${mirrorMain}:shared.txt`], { cwd: mirrorDir });
    expect(resolved).toContain('main-advance');
    expect(resolved).toContain('main-change + task-change');
  });

  test('two ships race for one base: the loser of the push fetches, rebases and pushes again, and both land', async () => {
    const { tmpRoot, home, workspacesRoot } = makeDirs();
    const { mirrorDir, seedDir } = await seedBareMirror(tmpRoot);
    await runGitOk(['remote', 'add', 'mirror', mirrorDir], { cwd: seedDir });
    const sid = 'sess_gh_race_00000001';
    const workspace = {
      repoKind: 'github',
      projectId: 'proj-gh-race',
      cloneUrl: mirrorDir,
      baseBranch: 'main',
    };
    let firstPush = '';

    const { receipts } = await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Add the task file',
          workspace,
          runEpoch: 1,
          clientMessageId: 'cm-race-1',
          commitIdentity: IDENTITY,
        },
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Ship to main',
          workspace,
          runEpoch: 2,
          clientMessageId: 'ship-race-1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_gh_race', targetBranch: 'main', customInstruction: false },
        },
      ],
      async (event) => {
        const cwd = event.cwd!;
        if (event.runEpoch === 1) {
          fs.writeFileSync(join(cwd, 'task.txt'), 'task change\n');
          return;
        }
        await runGitOk(['fetch', 'origin'], { cwd });
        fs.writeFileSync(join(seedDir, 'other.txt'), 'the other ship\n');
        await runGitOk(['add', 'other.txt'], { cwd: seedDir });
        await runGitOk(['commit', '-m', 'the other ship lands first'], {
          cwd: seedDir,
          env: commitEnv(IDENTITY),
        });
        await runGitOk(['push', 'mirror', 'HEAD:refs/heads/main'], { cwd: seedDir });
        const lost = await runGit(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], {
          cwd,
        });
        firstPush = `${lost.code} ${lost.stderr}`;
        await runGitOk(['fetch', 'origin'], { cwd });
        await runGitOk(['rebase', 'origin/main'], { cwd, env: commitEnv(IDENTITY) });
        await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], { cwd });
      },
    );

    expect(firstPush).toMatch(/^1 .*(fetch first|non-fast-forward)/s);
    const shipReceipt = receipts.at(-1) as {
      ship?: { state?: string; target?: string; headSha?: string };
    };
    const mirrorMain = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });
    expect(shipReceipt?.ship?.state).toBe('shipped');
    expect(shipReceipt?.ship?.headSha).toBe(mirrorMain);
    expect(await runGitOk(['show', `${mirrorMain}:task.txt`], { cwd: mirrorDir })).toBe(
      'task change',
    );
    expect(await runGitOk(['show', `${mirrorMain}:other.txt`], { cwd: mirrorDir })).toBe(
      'the other ship',
    );
  });

  test('push rejected by protected base branch -> task branch pushed and reason reported', async () => {
    const { tmpRoot, home, workspacesRoot } = makeDirs();
    const { mirrorDir } = await seedBareMirror(tmpRoot);
    const hookPath = join(mirrorDir, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\nwhile read oldrev newrev refname; do\n  if [ "$refname" = "refs/heads/main" ]; then\n    echo "main is protected: pull request required" >&2\n    exit 1\n  fi\ndone\nexit 0\n',
    );
    fs.chmodSync(hookPath, 0o755);

    const sid = 'sess_gh_reject_000001';
    const workspace = {
      repoKind: 'github',
      projectId: 'proj-gh-3',
      cloneUrl: mirrorDir,
      baseBranch: 'main',
    };
    const mainBefore = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });

    const { receipts } = await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Add guarded change',
          workspace,
          runEpoch: 1,
          clientMessageId: 'cm-r1',
          commitIdentity: IDENTITY,
        },
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Ship guarded change',
          workspace,
          runEpoch: 2,
          clientMessageId: 'ship-r1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_gh_reject', targetBranch: 'main', customInstruction: false },
        },
      ],
      async (event) => {
        if (event.runEpoch === 1) {
          fs.writeFileSync(join(event.cwd!, 'guarded.txt'), 'needs pr\n');
        } else {
          const pushMain = await runGit(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], {
            cwd: event.cwd!,
          });
          expect(pushMain.code).not.toBe(0);
          await runGitOk(['push', '--no-force', 'origin', `HEAD:refs/heads/cairn/task-${sid}`], {
            cwd: event.cwd!,
          });
        }
      },
    );

    const shipReceipt = receipts.at(-1) as {
      pushed?: boolean;
      ship?: { state?: string; target?: string; reason?: string };
    };
    const mainAfter = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });
    const taskBranchTip = await runGitOk(['rev-parse', `refs/heads/cairn/task-${sid}`], {
      cwd: mirrorDir,
    });
    expect(mainAfter).toBe(mainBefore);
    expect(taskBranchTip).toMatch(/^[0-9a-f]{40}$/);
    expect(shipReceipt?.pushed).toBe(true);
    expect(shipReceipt?.ship?.state).toBe('failed');
    expect(shipReceipt?.ship?.target).toBe(`cairn/task-${sid}`);
    expect(typeof shipReceipt?.ship?.reason).toBe('string');
    expect((shipReceipt?.ship?.reason ?? '').length).toBeGreaterThan(0);
  });

  test('local project with clean owner checkout merges into checked-out base branch; dirty checkout refuses leaving owner tree byte-identical', async () => {
    const { tmpRoot, home, workspacesRoot } = makeDirs();
    // 1. Clean owner checkout on main
    const cleanOwnerDir = join(tmpRoot, 'owner-clean');
    fs.mkdirSync(cleanOwnerDir, { recursive: true });
    await runGitOk(['init', '-b', 'main'], { cwd: cleanOwnerDir });
    fs.writeFileSync(join(cleanOwnerDir, 'README.md'), '# local clean\n');
    await runGitOk(['add', '-A'], { cwd: cleanOwnerDir });
    await runGitOk(['commit', '-m', 'init'], { cwd: cleanOwnerDir, env: commitEnv(IDENTITY) });

    const cleanSid = 'sess_loc_clean_000001';
    const cleanWs = {
      repoKind: 'local',
      projectId: 'proj-loc-clean',
      localPath: cleanOwnerDir,
      baseBranch: 'main',
    };
    const { receipts: cleanReceipts } = await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: cleanSid,
          runtime: 'antigravity',
          prompt: 'Add local feature',
          workspace: cleanWs,
          runEpoch: 1,
          clientMessageId: 'cm-lc1',
          commitIdentity: IDENTITY,
        },
        {
          type: 'oar.worker',
          sessionId: cleanSid,
          runtime: 'antigravity',
          prompt: 'Ship to local main',
          workspace: cleanWs,
          runEpoch: 2,
          clientMessageId: 'ship-lc1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_loc_clean', targetBranch: 'main', customInstruction: false },
        },
      ],
      async (event) => {
        if (event.runEpoch === 1) {
          fs.writeFileSync(join(event.cwd!, 'local-feature.txt'), 'clean local merge\n');
        }
      },
    );

    const cleanShipReceipt = cleanReceipts.at(-1) as {
      ship?: { state?: string; target?: string; headSha?: string };
    };
    expect(cleanShipReceipt?.ship?.state).toBe('shipped');
    expect(cleanShipReceipt?.ship?.target).toBe('main');
    expect(fs.existsSync(join(cleanOwnerDir, 'local-feature.txt'))).toBe(true);
    expect(fs.readFileSync(join(cleanOwnerDir, 'local-feature.txt'), 'utf8')).toBe(
      'clean local merge\n',
    );
    const ownerHead = await runGitOk(['rev-parse', 'HEAD'], { cwd: cleanOwnerDir });
    expect(cleanShipReceipt?.ship?.headSha).toBe(ownerHead);

    // 2. Dirty owner checkout -> refused, owner tree & refs byte-identical
    const dirtyOwnerDir = join(tmpRoot, 'owner-dirty');
    fs.mkdirSync(dirtyOwnerDir, { recursive: true });
    await runGitOk(['init', '-b', 'main'], { cwd: dirtyOwnerDir });
    fs.writeFileSync(join(dirtyOwnerDir, 'README.md'), '# local dirty\n');
    await runGitOk(['add', '-A'], { cwd: dirtyOwnerDir });
    await runGitOk(['commit', '-m', 'init'], { cwd: dirtyOwnerDir, env: commitEnv(IDENTITY) });

    const dirtySid = 'sess_loc_dirty_000001';
    const dirtyWs = {
      repoKind: 'local',
      projectId: 'proj-loc-dirty',
      localPath: dirtyOwnerDir,
      baseBranch: 'main',
    };
    const home2 = join(tmpRoot, 'home2');
    const ws2 = join(tmpRoot, 'workspaces2');
    fs.mkdirSync(home2, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });

    // Epoch 1 prepares and commits on task branch while clean
    await runFrames(
      home2,
      ws2,
      [
        {
          type: 'oar.worker',
          sessionId: dirtySid,
          runtime: 'antigravity',
          prompt: 'Add dirty test feature',
          workspace: dirtyWs,
          runEpoch: 1,
          clientMessageId: 'cm-ld1',
          commitIdentity: IDENTITY,
        },
      ],
      async (event) => {
        fs.writeFileSync(join(event.cwd!, 'should-not-land.txt'), 'blocked by dirty tree\n');
      },
    );

    // Owner dirties checkout before clicking Ship
    fs.appendFileSync(join(dirtyOwnerDir, 'README.md'), 'owner uncommitted line\n');
    fs.writeFileSync(join(dirtyOwnerDir, 'untracked-wip.txt'), 'wip\n');
    const beforeHead = await runGitOk(['rev-parse', 'HEAD'], { cwd: dirtyOwnerDir });
    const beforeStatus = await runGitOk(['status', '--porcelain=v1', '-uall'], {
      cwd: dirtyOwnerDir,
    });
    const beforeTree = treeSnapshot(dirtyOwnerDir);

    const { receipts: dirtyReceipts } = await runFrames(
      home2,
      ws2,
      [
        {
          type: 'oar.worker',
          sessionId: dirtySid,
          runtime: 'antigravity',
          prompt: 'Ship into dirty owner checkout',
          workspace: dirtyWs,
          runEpoch: 2,
          clientMessageId: 'ship-ld1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_loc_dirty', targetBranch: 'main', customInstruction: false },
        },
      ],
      async () => {},
    );

    const dirtyShipReceipt = dirtyReceipts.at(-1) as {
      ship?: { state?: string; reason?: string };
    };
    expect(dirtyShipReceipt?.ship?.state).toBe('failed');
    expect(typeof dirtyShipReceipt?.ship?.reason).toBe('string');
    expect((dirtyShipReceipt?.ship?.reason ?? '').length).toBeGreaterThan(0);

    const afterHead = await runGitOk(['rev-parse', 'HEAD'], { cwd: dirtyOwnerDir });
    const afterStatus = await runGitOk(['status', '--porcelain=v1', '-uall'], {
      cwd: dirtyOwnerDir,
    });
    const afterTree = treeSnapshot(dirtyOwnerDir);
    expect(afterHead).toBe(beforeHead);
    expect(afterStatus).toBe(beforeStatus);
    expect(afterTree).toBe(beforeTree);
    expect(fs.existsSync(join(dirtyOwnerDir, 'should-not-land.txt'))).toBe(false);
  });

  test('local custom shipInstruction is refused before the agent turn when the owner checkout is dirty', async () => {
    const { tmpRoot, home, workspacesRoot } = makeDirs();
    const ownerDir = join(tmpRoot, 'owner-custom-dirty');
    fs.mkdirSync(ownerDir, { recursive: true });
    await runGitOk(['init', '-b', 'main'], { cwd: ownerDir });
    fs.writeFileSync(join(ownerDir, 'README.md'), '# local custom dirty\n');
    await runGitOk(['add', '-A'], { cwd: ownerDir });
    await runGitOk(['commit', '-m', 'init'], { cwd: ownerDir, env: commitEnv(IDENTITY) });

    const sid = 'sess_loc_custom_dirty01';
    const workspace = {
      repoKind: 'local',
      projectId: 'proj-loc-custom-dirty',
      localPath: ownerDir,
      baseBranch: 'main',
    };

    await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Add gated local feature',
          workspace,
          runEpoch: 1,
          clientMessageId: 'cm-lcd1',
          commitIdentity: IDENTITY,
        },
      ],
      async (event) => {
        fs.writeFileSync(join(event.cwd!, 'gate-candidate.txt'), 'must not land while dirty\n');
      },
    );

    fs.appendFileSync(join(ownerDir, 'README.md'), 'owner uncommitted line\n');
    fs.writeFileSync(join(ownerDir, 'untracked-owner-wip.txt'), 'wip\n');
    const beforeHead = await runGitOk(['rev-parse', 'HEAD'], { cwd: ownerDir });
    const beforeStatus = await runGitOk(['status', '--porcelain=v1', '-uall'], {
      cwd: ownerDir,
    });
    const beforeTree = treeSnapshot(ownerDir);

    let customTurnRan = false;
    const { appendBodies } = await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Run the project gate and merge through integrate-slice.',
          workspace,
          runEpoch: 2,
          clientMessageId: 'ship-lcd1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_loc_custom_dirty', targetBranch: 'main', customInstruction: true },
        },
      ],
      async () => {
        customTurnRan = true;
      },
    );

    expect(customTurnRan).toBe(false);
    const errorPayloads = appendBodies.flatMap((body) =>
      body.records.flatMap((record) =>
        record.kind === 'error' && typeof record.payload === 'object' && record.payload !== null
          ? [record.payload as { reason?: unknown; message?: unknown }]
          : [],
      ),
    );
    expect(
      errorPayloads.some((payload) =>
        String(payload.reason ?? payload.message ?? '').includes('未提交改动'),
      ),
    ).toBe(true);
    expect(await runGitOk(['rev-parse', 'HEAD'], { cwd: ownerDir })).toBe(beforeHead);
    expect(await runGitOk(['status', '--porcelain=v1', '-uall'], { cwd: ownerDir })).toBe(
      beforeStatus,
    );
    expect(treeSnapshot(ownerDir)).toBe(beforeTree);
    expect(fs.existsSync(join(ownerDir, 'gate-candidate.txt'))).toBe(false);
  });

  test('custom shipInstruction pushing to shipped/<id> is detected and recorded as shipped', async () => {
    const { tmpRoot, home, workspacesRoot } = makeDirs();
    const { mirrorDir } = await seedBareMirror(tmpRoot);
    const sid = 'sess_custom_ship_0001';
    const customTarget = `shipped/${sid}`;
    const workspace = {
      repoKind: 'github',
      projectId: 'proj-gh-custom',
      cloneUrl: mirrorDir,
      baseBranch: 'main',
    };

    const { receipts } = await runFrames(
      home,
      workspacesRoot,
      [
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: 'Add custom-shipped file',
          workspace,
          runEpoch: 1,
          clientMessageId: 'cm-cust-1',
          commitIdentity: IDENTITY,
        },
        {
          type: 'oar.worker',
          sessionId: sid,
          runtime: 'antigravity',
          prompt: `Push HEAD to origin branch ${customTarget} without force.`,
          workspace,
          runEpoch: 2,
          clientMessageId: 'ship-cust-1',
          commitIdentity: IDENTITY,
          ship: { shipId: 'ship_custom_1', targetBranch: 'main', customInstruction: true },
        },
      ],
      async (event) => {
        if (event.runEpoch === 1) {
          fs.writeFileSync(join(event.cwd!, 'custom.txt'), 'custom target branch\n');
        } else {
          await runGitOk(['push', '--no-force', 'origin', `HEAD:refs/heads/${customTarget}`], {
            cwd: event.cwd!,
          });
        }
      },
    );

    const shipReceipt = receipts.at(-1) as {
      ship?: { state?: string; target?: string; headSha?: string };
    };
    const customSha = await runGitOk(['rev-parse', `refs/heads/${customTarget}`], {
      cwd: mirrorDir,
    });
    expect(shipReceipt?.ship?.state).toBe('shipped');
    expect(shipReceipt?.ship?.target).toBe(customTarget);
    expect(shipReceipt?.ship?.headSha).toBe(customSha);
  });
  describe('custom shipInstruction that leaves main untouched explains itself', () => {
    async function runFailedCustomShip(
      sid: string,
      onShipTurn: (cwd: string) => Promise<void>,
    ): Promise<{ ship?: { state?: string; reason?: string; detail?: string } }> {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir } = await seedBareMirror(tmpRoot);
      const workspace = {
        repoKind: 'github',
        projectId: 'proj-gh-custom-fail',
        cloneUrl: mirrorDir,
        baseBranch: 'main',
      };
      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Add a file',
            workspace,
            runEpoch: 1,
            clientMessageId: 'cm-fail-1',
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Run the gate',
            workspace,
            runEpoch: 2,
            clientMessageId: 'ship-fail-1',
            commitIdentity: IDENTITY,
            ship: { shipId: `ship_${sid}`, targetBranch: 'main', customInstruction: true },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) fs.writeFileSync(join(event.cwd!, 'f.txt'), 'f\n');
          else await onShipTurn(event.cwd!);
        },
      );
      return receipts.at(-1) as { ship?: { state?: string; reason?: string; detail?: string } };
    }

    test('records the gate exit code and a redacted tail of its output in ship.detail', async () => {
      const leaked = ['ghp', '_', 'a'.repeat(36)].join('');
      const receipt = await runFailedCustomShip('sess_custom_fail_0001', async (cwd) => {
        const gitDir = (await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd })).trim();
        fs.writeFileSync(
          join(gitDir, 'cairn-ship-outcome.json'),
          JSON.stringify({
            exitCode: 1,
            at: Date.now(),
            tail: `fast gate failed: comment-source-gate (exit 1)\ntoken ${leaked}`,
          }),
        );
      });
      expect(receipt.ship?.state).toBe('failed');
      expect(receipt.ship?.detail).toContain('合并指令退出码 1');
      expect(receipt.ship?.detail).toContain('comment-source-gate (exit 1)');
      expect(receipt.ship?.detail).not.toContain(leaked);
    });

    test('says so when the instruction left no result at all', async () => {
      const receipt = await runFailedCustomShip('sess_custom_fail_0002', async () => {});
      expect(receipt.ship?.state).toBe('failed');
      expect(receipt.ship?.detail).toContain('没有找到合并指令的执行结果');
    });

    test('ignores an outcome left by an earlier ship attempt', async () => {
      const receipt = await runFailedCustomShip('sess_custom_fail_0003', async (cwd) => {
        const gitDir = (await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd })).trim();
        fs.writeFileSync(
          join(gitDir, 'cairn-ship-outcome.json'),
          JSON.stringify({ exitCode: 1, at: Date.now() - 3_600_000, tail: 'stale failure' }),
        );
      });
      expect(receipt.ship?.detail).toContain('没有找到合并指令的执行结果');
      expect(receipt.ship?.detail).not.toContain('stale failure');
    });
  });

  describe('a custom ship command that outlives the turn settles the verdict on its own completion', () => {
    const SHIP_OUTCOME_MODULE = fileURLToPath(
      new URL('../../../scripts/ops/ship-outcome.mjs', import.meta.url),
    );

    async function runBackgroundedShip(
      sid: string,
      childBody: (input: { exitCode: number; push: boolean }) => string,
      outcome: { exitCode: number; push: boolean },
    ): Promise<{ ship?: { state?: string; reason?: string; detail?: string } }> {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir } = await seedBareMirror(tmpRoot);
      const workspace = {
        repoKind: 'github',
        projectId: `proj-bg-${sid}`,
        cloneUrl: mirrorDir,
        baseBranch: 'main',
      };
      const scriptPath = join(tmpRoot, `${sid}.mjs`);
      fs.writeFileSync(scriptPath, childBody(outcome));
      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Add a file',
            workspace,
            runEpoch: 1,
            clientMessageId: `cm-${sid}`,
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Run the merge script',
            workspace,
            runEpoch: 2,
            clientMessageId: `ship-${sid}`,
            commitIdentity: IDENTITY,
            ship: { shipId: `ship_${sid}`, targetBranch: 'main', customInstruction: true },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) {
            fs.writeFileSync(join(event.cwd!, 'bg.txt'), 'bg\n');
            return;
          }
          const gitDir = (
            await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd: event.cwd! })
          ).trim();
          const child = spawn(process.execPath, [scriptPath, event.cwd!], {
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
          const deadline = Date.now() + 10_000;
          while (!fs.existsSync(join(gitDir, 'cairn-ship-outcome.json'))) {
            if (Date.now() > deadline) throw new Error('ship script never recorded its start');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        },
      );
      return receipts.at(-1) as { ship?: { state?: string; reason?: string; detail?: string } };
    }

    const scriptBody = ({ exitCode, push }: { exitCode: number; push: boolean }) => `
      import { spawnSync } from 'node:child_process';
      import { recordShipOutcome, recordShipStarted } from ${JSON.stringify(SHIP_OUTCOME_MODULE)};
      const cwd = process.argv[2];
      recordShipStarted(cwd);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      ${push ? "spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd });" : ''}
      recordShipOutcome(cwd, { exitCode: ${exitCode}, output: 'gate said: ${exitCode === 0 ? 'ok' : 'comment-source-gate failed'}' });
    `;

    test('turn ends while the script runs, then it lands: shipped', async () => {
      const receipt = await runBackgroundedShip('sess_bg_ok_000001', scriptBody, {
        exitCode: 0,
        push: true,
      });
      expect(receipt.ship?.state).toBe('shipped');
    });

    test('turn ends while the script runs, then it fails: failed with the gate output', async () => {
      const receipt = await runBackgroundedShip('sess_bg_fail_00001', scriptBody, {
        exitCode: 1,
        push: false,
      });
      expect(receipt.ship?.state).toBe('failed');
      expect(receipt.ship?.detail).toContain('合并指令退出码 1');
      expect(receipt.ship?.detail).toContain('comment-source-gate failed');
    });

    test('the script process died without recording a result: failed as interrupted', async () => {
      const receipt = await runBackgroundedShip(
        'sess_bg_dead_000001',
        () => `
          import { recordShipStarted } from ${JSON.stringify(SHIP_OUTCOME_MODULE)};
          recordShipStarted(process.argv[2]);
          process.kill(process.pid, 'SIGKILL');
        `,
        { exitCode: 0, push: false },
      );
      expect(receipt.ship?.state).toBe('failed');
      expect(receipt.ship?.detail).toContain('被中断');
    });
  });

  describe('remote ship receipt prioritizes targetBranch and verifies commit ancestry', () => {
    async function pushCommitToMirrorBranch(
      repoDir: string,
      mirrorDir: string,
      branchName: string,
      fileName: string,
      content: string,
    ): Promise<string> {
      const remotes = await runGitOk(['remote'], { cwd: repoDir });
      if (!remotes.split('\n').includes('mirror')) {
        await runGitOk(['remote', 'add', 'mirror', mirrorDir], { cwd: repoDir });
      }
      fs.writeFileSync(join(repoDir, fileName), content);
      await runGitOk(['add', fileName], { cwd: repoDir });
      await runGitOk(['commit', '-m', `advance ${branchName}`], {
        cwd: repoDir,
        env: commitEnv(IDENTITY),
      });
      await runGitOk(['push', 'mirror', `HEAD:refs/heads/${branchName}`], { cwd: repoDir });
      return runGitOk(['rev-parse', `refs/heads/${branchName}`], { cwd: mirrorDir });
    }

    test('custom ship lands on main even when cairn/simplify-cut and another task branch move concurrently', async () => {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir, seedDir } = await seedBareMirror(tmpRoot);
      const sid = 'sess_conc_custom_0001';
      const workspace = {
        repoKind: 'github',
        projectId: 'proj-conc-1',
        cloneUrl: mirrorDir,
        baseBranch: 'main',
      };

      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Add concurrent feature',
            workspace,
            runEpoch: 1,
            clientMessageId: 'cm-cc1',
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Run ship-cairn-task to land on main.',
            workspace,
            runEpoch: 2,
            clientMessageId: 'ship-cc1',
            commitIdentity: IDENTITY,
            ship: { shipId: 'ship_cc_1', targetBranch: 'main', customInstruction: true },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) {
            fs.writeFileSync(join(event.cwd!, 'feature-cc.txt'), 'concurrent main\n');
          } else {
            await pushCommitToMirrorBranch(
              seedDir,
              mirrorDir,
              'cairn/simplify-cut',
              'simplify.txt',
              'concurrent cut\n',
            );
            await pushCommitToMirrorBranch(
              seedDir,
              mirrorDir,
              'cairn/task-unrelated',
              'other-task.txt',
              'other task\n',
            );
            await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], {
              cwd: event.cwd!,
            });
          }
        },
      );

      const shipReceipt = receipts.at(-1) as {
        branch?: string;
        pushed?: boolean;
        ship?: { state?: string; target?: string; headSha?: string };
      };
      const mirrorMain = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });
      expect(shipReceipt.branch).toBe('main');
      expect(shipReceipt.pushed).toBe(true);
      expect(shipReceipt.ship?.state).toBe('shipped');
      expect(shipReceipt.ship?.target).toBe('main');
      expect(shipReceipt.ship?.headSha).toBe(mirrorMain);
    });

    test('custom ship lands headSha on main and another lane pushes C2 on top without local fetch', async () => {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir } = await seedBareMirror(tmpRoot);
      const otherClone = join(tmpRoot, 'other-lane');
      await runGitOk(['clone', mirrorDir, otherClone], { cwd: tmpRoot });
      const sid = 'sess_conc_custom_c2';
      const workspace = {
        repoKind: 'github',
        projectId: 'proj-conc-c2',
        cloneUrl: mirrorDir,
        baseBranch: 'main',
      };

      let mainAfterC2 = '';
      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Add feature before C2',
            workspace,
            runEpoch: 1,
            clientMessageId: 'cm-c2',
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Land on main',
            workspace,
            runEpoch: 2,
            clientMessageId: 'ship-c2',
            commitIdentity: IDENTITY,
            ship: { shipId: 'ship_cc_c2', targetBranch: 'main', customInstruction: true },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) {
            fs.writeFileSync(join(event.cwd!, 'feature-c2.txt'), 'before c2\n');
          } else {
            await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], {
              cwd: event.cwd!,
            });
            await runGitOk(['fetch', 'origin'], { cwd: otherClone });
            await runGitOk(['checkout', '-B', 'main', 'origin/main'], { cwd: otherClone });
            fs.writeFileSync(join(otherClone, 'c2.txt'), 'concurrent c2 on main\n');
            await runGitOk(['add', 'c2.txt'], { cwd: otherClone });
            await runGitOk(['commit', '-m', 'c2 on main'], {
              cwd: otherClone,
              env: commitEnv(IDENTITY),
            });
            await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: otherClone });
            mainAfterC2 = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });
            fs.writeFileSync(join(otherClone, 'simplify-c2.txt'), 'concurrent simplify\n');
            await runGitOk(['add', 'simplify-c2.txt'], { cwd: otherClone });
            await runGitOk(['commit', '-m', 'simplify'], {
              cwd: otherClone,
              env: commitEnv(IDENTITY),
            });
            await runGitOk(['push', 'origin', 'HEAD:refs/heads/cairn/simplify-cut'], {
              cwd: otherClone,
            });
          }
        },
      );

      const shipReceipt = receipts.at(-1) as {
        branch?: string;
        ship?: { state?: string; target?: string; headSha?: string };
      };
      expect(shipReceipt.branch).toBe('main');
      expect(shipReceipt.ship?.state).toBe('shipped');
      expect(shipReceipt.ship?.target).toBe('main');
      expect(shipReceipt.ship?.headSha).toBe(mainAfterC2);
    });

    test('default ship lands headSha on main even when another lane pushes C2 on top before receipt runs', async () => {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir } = await seedBareMirror(tmpRoot);
      const otherClone = join(tmpRoot, 'other-default-c2');
      await runGitOk(['clone', mirrorDir, otherClone], { cwd: tmpRoot });
      const sid = 'sess_def_c2_0001';
      const workspace = {
        repoKind: 'github',
        projectId: 'proj-def-c2',
        cloneUrl: mirrorDir,
        baseBranch: 'main',
      };

      let mainAfterC2 = '';
      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Add feature for default ship',
            workspace,
            runEpoch: 1,
            clientMessageId: 'cm-dc2',
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Ship to main',
            workspace,
            runEpoch: 2,
            clientMessageId: 'ship-dc2',
            commitIdentity: IDENTITY,
            ship: { shipId: 'ship_def_c2', targetBranch: 'main', customInstruction: false },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) {
            fs.writeFileSync(join(event.cwd!, 'def-c2.txt'), 'default ship\n');
          } else {
            await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], {
              cwd: event.cwd!,
            });
            await runGitOk(['fetch', 'origin'], { cwd: otherClone });
            await runGitOk(['checkout', '-B', 'main', 'origin/main'], { cwd: otherClone });
            fs.writeFileSync(join(otherClone, 'later-c2.txt'), 'later c2\n');
            await runGitOk(['add', 'later-c2.txt'], { cwd: otherClone });
            await runGitOk(['commit', '-m', 'later c2'], {
              cwd: otherClone,
              env: commitEnv(IDENTITY),
            });
            await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: otherClone });
            mainAfterC2 = await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir });
          }
        },
      );

      const shipReceipt = receipts.at(-1) as {
        branch?: string;
        ship?: { state?: string; target?: string; headSha?: string };
      };
      expect(shipReceipt.branch).toBe('main');
      expect(shipReceipt.ship?.state).toBe('shipped');
      expect(shipReceipt.ship?.target).toBe('main');
      expect(shipReceipt.ship?.headSha).toBe(mainAfterC2);
    });

    test('failed custom ship stays failed when unrelated commits move both cairn/simplify-cut and main', async () => {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir, seedDir } = await seedBareMirror(tmpRoot);
      const sid = 'sess_fail_unrelated_01';
      const workspace = {
        repoKind: 'github',
        projectId: 'proj-fail-unrelated',
        cloneUrl: mirrorDir,
        baseBranch: 'main',
      };

      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Write unshipped task change',
            workspace,
            runEpoch: 1,
            clientMessageId: 'cm-fu1',
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Run custom gate without landing',
            workspace,
            runEpoch: 2,
            clientMessageId: 'ship-fu1',
            commitIdentity: IDENTITY,
            ship: { shipId: 'ship_fail_unrel', targetBranch: 'main', customInstruction: true },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) {
            fs.writeFileSync(join(event.cwd!, 'unlanded.txt'), 'not landed\n');
          } else {
            await pushCommitToMirrorBranch(
              seedDir,
              mirrorDir,
              'cairn/simplify-cut',
              'unrelated-cut.txt',
              'cut\n',
            );
            await pushCommitToMirrorBranch(
              seedDir,
              mirrorDir,
              'main',
              'unrelated-main.txt',
              'other lane landed\n',
            );
          }
        },
      );

      const shipReceipt = receipts.at(-1) as {
        ship?: { state?: string; target?: string };
      };
      expect(shipReceipt.ship?.state).toBe('failed');
      expect(shipReceipt.ship?.target).toBe(`cairn/task-${sid}`);
    });

    test('failed custom ship that pushed HEAD to preflight/* stays failed with and without outcome file', async () => {
      for (const writeOutcome of [true, false]) {
        const { tmpRoot, home, workspacesRoot } = makeDirs();
        const { mirrorDir } = await seedBareMirror(tmpRoot);
        const sid = writeOutcome ? 'sess_preflight_out_1' : 'sess_preflight_no_out_1';
        const workspace = {
          repoKind: 'github',
          projectId: `proj-preflight-${writeOutcome ? 'with' : 'no'}`,
          cloneUrl: mirrorDir,
          baseBranch: 'main',
        };

        const { receipts } = await runFrames(
          home,
          workspacesRoot,
          [
            {
              type: 'oar.worker',
              sessionId: sid,
              runtime: 'antigravity',
              prompt: 'Edit code for preflight test',
              workspace,
              runEpoch: 1,
              clientMessageId: 'cm-pf1',
              commitIdentity: IDENTITY,
            },
            {
              type: 'oar.worker',
              sessionId: sid,
              runtime: 'antigravity',
              prompt: 'Run preflight and push-queue',
              workspace,
              runEpoch: 2,
              clientMessageId: 'ship-pf1',
              commitIdentity: IDENTITY,
              ship: {
                shipId: `ship_pf_${writeOutcome}`,
                targetBranch: 'main',
                customInstruction: true,
              },
            },
          ],
          async (event) => {
            if (event.runEpoch === 1) {
              fs.writeFileSync(join(event.cwd!, 'preflight-work.txt'), 'work\n');
            } else {
              await runGitOk(
                ['push', '--no-force', 'origin', 'HEAD:refs/heads/preflight/m-test/lane-1'],
                {
                  cwd: event.cwd!,
                },
              );
              if (writeOutcome) {
                const gitDir = (
                  await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd: event.cwd! })
                ).trim();
                fs.writeFileSync(
                  join(gitDir, 'cairn-ship-outcome.json'),
                  JSON.stringify({ exitCode: 1, at: Date.now(), tail: 'preflight failed on ci' }),
                );
              }
            }
          },
        );

        const shipReceipt = receipts.at(-1) as {
          ship?: { state?: string; target?: string; detail?: string };
        };
        expect(shipReceipt.ship?.state).toBe('failed');
        expect(shipReceipt.ship?.target).toBe(`cairn/task-${sid}`);
        if (writeOutcome) {
          expect(shipReceipt.ship?.detail).toContain('合并指令退出码 1');
        }
      }
    });

    test('custom ship pushing to shipped/<id> succeeds even when cairn/simplify-cut moves concurrently', async () => {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir, seedDir } = await seedBareMirror(tmpRoot);
      const sid = 'sess_custom_shipped_conc';
      const customTarget = `shipped/${sid}`;
      const workspace = {
        repoKind: 'github',
        projectId: 'proj-custom-conc',
        cloneUrl: mirrorDir,
        baseBranch: 'main',
      };

      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Add custom shipped file',
            workspace,
            runEpoch: 1,
            clientMessageId: 'cm-csc1',
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: `Push HEAD to ${customTarget}.`,
            workspace,
            runEpoch: 2,
            clientMessageId: 'ship-csc1',
            commitIdentity: IDENTITY,
            ship: { shipId: 'ship_csc_1', targetBranch: 'main', customInstruction: true },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) {
            fs.writeFileSync(join(event.cwd!, 'custom-conc.txt'), 'custom shipped\n');
          } else {
            await pushCommitToMirrorBranch(
              seedDir,
              mirrorDir,
              'cairn/simplify-cut',
              'cut-concurrent.txt',
              'cut\n',
            );
            await runGitOk(['push', '--no-force', 'origin', `HEAD:refs/heads/${customTarget}`], {
              cwd: event.cwd!,
            });
          }
        },
      );

      const shipReceipt = receipts.at(-1) as {
        branch?: string;
        ship?: { state?: string; target?: string; headSha?: string };
      };
      const customSha = await runGitOk(['rev-parse', `refs/heads/${customTarget}`], {
        cwd: mirrorDir,
      });
      expect(shipReceipt.branch).toBe(customTarget);
      expect(shipReceipt.ship?.state).toBe('shipped');
      expect(shipReceipt.ship?.target).toBe(customTarget);
      expect(shipReceipt.ship?.headSha).toBe(customSha);
    });

    test('custom ship targeting release prefers release over alphabetically earlier preflight branch', async () => {
      const { tmpRoot, home, workspacesRoot } = makeDirs();
      const { mirrorDir, seedDir } = await seedBareMirror(tmpRoot);
      await runGitOk(['remote', 'add', 'mirror', mirrorDir], { cwd: seedDir });
      await runGitOk(['push', 'mirror', 'HEAD:refs/heads/release'], { cwd: seedDir });

      const sid = 'sess_release_target_01';
      const workspace = {
        repoKind: 'github',
        projectId: 'proj-release-1',
        cloneUrl: mirrorDir,
        baseBranch: 'release',
      };

      const { receipts } = await runFrames(
        home,
        workspacesRoot,
        [
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Add release feature',
            workspace,
            runEpoch: 1,
            clientMessageId: 'cm-rel1',
            commitIdentity: IDENTITY,
          },
          {
            type: 'oar.worker',
            sessionId: sid,
            runtime: 'antigravity',
            prompt: 'Push preflight and release',
            workspace,
            runEpoch: 2,
            clientMessageId: 'ship-rel1',
            commitIdentity: IDENTITY,
            ship: { shipId: 'ship_rel_1', targetBranch: 'release', customInstruction: true },
          },
        ],
        async (event) => {
          if (event.runEpoch === 1) {
            fs.writeFileSync(join(event.cwd!, 'release.txt'), 'release feature\n');
          } else {
            await runGitOk(
              ['push', '--no-force', 'origin', 'HEAD:refs/heads/preflight/m-test/lane-1'],
              {
                cwd: event.cwd!,
              },
            );
            await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/release'], {
              cwd: event.cwd!,
            });
          }
        },
      );

      const shipReceipt = receipts.at(-1) as {
        branch?: string;
        ship?: { state?: string; target?: string; headSha?: string };
      };
      const releaseSha = await runGitOk(['rev-parse', 'refs/heads/release'], { cwd: mirrorDir });
      expect(shipReceipt.branch).toBe('release');
      expect(shipReceipt.ship?.state).toBe('shipped');
      expect(shipReceipt.ship?.target).toBe('release');
      expect(shipReceipt.ship?.headSha).toBe(releaseSha);
    });
  });
});
