import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type UtcInstant, utcInstantFromDate } from '@botiverse/oar';
import { machineAccountsCapabilitiesSchema, workspaceFileInstanceSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { connectOarMachineRunner } from '../src/engine/machine-oar-runner.js';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/engine/oar/runner-accounts.js';
import type { OarWorkerRunInput } from '../src/engine/oar/worker-adapter.js';
import { saveMachineJson, statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';
import { commitEnv, runGit } from '../src/workspace/git/index.js';
import { fakeLogger } from './fake-logger.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 's152-agent', email: 's152@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = testTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('s152 acceptance-1212 daemon defects', () => {
  test('#1 & #2: connectOarMachineRunner keeps [Workspace] note out of user prompt and reports bound workspaceFileInstance for reply file reads', async () => {
    stubOutInheritedGitConfig();
    const tmpRoot = makeTemp('s152-runner-');
    const home = join(tmpRoot, 'home');
    const workspacesRoot = join(tmpRoot, 'workspaces');
    const localRepoDir = join(tmpRoot, 'demo-repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspacesRoot, { recursive: true });
    mkdirSync(localRepoDir, { recursive: true });

    await runGit(['init', '-b', 'main'], { cwd: localRepoDir });
    writeFileSync(join(localRepoDir, 'README.md'), '# demo\n');
    await runGit(['add', '-A'], { cwd: localRepoDir });
    await runGit(['commit', '-m', 'init'], {
      cwd: localRepoDir,
      env: commitEnv(IDENTITY),
    });

    const sessionId = '01a0b880-5152-7000-8000-000000000001';
    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-s152-runner',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    let capturedEvent: OarWorkerRunInput | undefined;
    const statusBodies: Array<Record<string, unknown>> = [];
    let fileReadReply: Record<string, unknown> | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();

    const ac = new AbortController();
    let resolveStatusDone!: () => void;
    const statusDone = new Promise<void>((resolve) => {
      resolveStatusDone = resolve;
    });
    let resolveFileRead!: () => void;
    const fileReadDone = new Promise<void>((resolve) => {
      resolveFileRead = resolve;
    });

    const userPrompt = '请写出 media/wallpaper.png 的相对路径。';
    const frame = {
      type: 'oar.worker',
      sessionId,
      runtime: 'pi',
      prompt: userPrompt,
      workspace: {
        repoKind: 'local',
        projectId: 'proj-s152-1',
        localPath: localRepoDir,
        baseBranch: 'main',
      },
      runEpoch: 1,
      clientMessageId: `cm-${sessionId}`,
      commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.includes('/workspaces/reclaimable')) {
        return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
      }
      if (url.includes('/api/machine/stream')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-s152-1' })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            ac.signal.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {}
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
        return new Response(
          JSON.stringify({
            sessionId,
            runEpoch: 1,
            accepted: 1,
            duplicates: 0,
            lastGlobalSeq: 1,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        statusBodies.push(body);
        if (body.status === 'completed') resolveStatusDone();
        return new Response(
          JSON.stringify({
            session: {
              id: sessionId,
              teamId: 'team-1',
              kind: 'worker',
              runtime: 'pi',
              machineId: 'm-s152-runner',
              status: body.status ?? 'completed',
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
      if (url.includes('/api/machine/workspace-file/')) {
        fileReadReply = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        resolveFileRead();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const runner = await connectOarMachineRunner({
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 's152-runner',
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
        maxBackoffMs: 20,
        runSession: async (event, ctx) => {
          capturedEvent = event;
          mkdirSync(join(event.cwd as string, 'media'), { recursive: true });
          writeFileSync(join(event.cwd as string, 'media', 'note.txt'), 'hello from worktree\n');
          await ctx.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
          });
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    });

    await statusDone;

    // #2: User prompt stays untouched (no [Workspace] prefix), while appendSystemPrompt carries [Workspace] boundary!
    expect(capturedEvent).toBeDefined();
    expect(capturedEvent!.prompt).toBe(userPrompt);
    expect(capturedEvent!.prompt).not.toContain('[Workspace]');
    expect(capturedEvent!.appendSystemPrompt).toContain('[Workspace]');
    expect(capturedEvent!.appendSystemPrompt).toContain(capturedEvent!.cwd as string);

    // #1: Status payload carries bound workspaceFileInstance token that opens files inside worktreeCwd
    const completedStatus = statusBodies.find((b) => b.status === 'completed');
    expect(completedStatus).toBeDefined();
    const boundToken = completedStatus?.workspace;
    expect(workspaceFileInstanceSchema.safeParse(boundToken).success).toBe(true);

    streamController!.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({
          type: 'workspace.file.read',
          requestId: '11111111-2222-4333-8444-555555555555',
          workspace: boundToken,
          path: 'media/note.txt',
        })}\n\n`,
      ),
    );
    await fileReadDone;
    expect(fileReadReply).toEqual({
      connectionId: 'conn-s152-1',
      result: { status: 'ok', text: 'hello from worktree\n' },
    });

    ac.abort();
    await runner.done.catch(() => {});
    await runner.dispose();
  });

  test('#4: RunnerAccountsManager.snapshot emits canonical window IDs as name and carries id, durationMs, and scope', async () => {
    const home = makeTemp('s152-acct-windows-');
    const toUtc = (iso: string): UtcInstant => {
      const parsed = utcInstantFromDate(new Date(iso));
      if (!parsed) throw new Error(`invalid utc: ${iso}`);
      return parsed;
    };
    const claudeStub: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/claude',
        version: '1.0.0',
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        source: 'cli',
        account: { email: 'ian@cairn.local', plan: 'max' },
      }),
      accountUsage: async () => ({
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'five_hour',
            label: 'Current session',
            usedRatio: 0.25,
            durationMs: 18_000_000,
            scope: { kind: 'account' },
            resetsAt: toUtc('2026-12-12T23:00:00.000Z'),
          },
          {
            id: 'seven_day',
            label: 'Current week (all models)',
            usedRatio: 0.94,
            durationMs: 604_800_000,
            scope: { kind: 'account' },
            resetsAt: toUtc('2026-12-15T00:00:00.000Z'),
          },
          {
            id: 'seven_day_sonnet',
            label: 'Current week (Fable)',
            usedRatio: 1,
            durationMs: 604_800_000,
            scope: { kind: 'model', name: 'Fable' },
            resetsAt: toUtc('2026-12-15T00:00:00.000Z'),
          },
        ],
      }),
    };

    const codexStub: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/codex',
        version: '1.0.0',
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        source: 'cli',
        account: { email: 'ian@cairn.local', plan: 'pro' },
      }),
      accountUsage: async () => ({
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'codex:primary',
            label: 'Codex · 5 hours',
            usedRatio: 0.4,
            durationMs: 18_000_000,
            scope: { kind: 'account' },
            resetsAt: toUtc('2026-12-12T23:00:00.000Z'),
          },
          {
            id: 'codex:secondary',
            label: 'Codex · 1 week',
            usedRatio: 0.8,
            durationMs: 604_800_000,
            scope: { kind: 'account' },
            resetsAt: toUtc('2026-12-16T00:00:00.000Z'),
          },
        ],
      }),
    };

    const unavailableStub: RunnerAccountRuntime = {
      installation: async () => ({ kind: 'not_found' }),
    };

    const mgr = new RunnerAccountsManager({
      home,
      runtimes: {
        claude: claudeStub,
        codex: codexStub,
        devin: unavailableStub,
        opencode: unavailableStub,
        antigravity: unavailableStub,
      },
    });
    await mgr.importHostLogin('claude');
    await mgr.importHostLogin('codex');

    const snap = await mgr.snapshot();
    const parsed = machineAccountsCapabilitiesSchema.parse(snap);

    const claudeWindows = parsed.claude?.accounts[0]?.usage?.windows;
    expect(claudeWindows).toEqual([
      {
        name: 'five_hour',
        id: 'five_hour',
        durationMs: 18_000_000,
        scope: { kind: 'account' },
        usedPercent: 25,
        resetsAt: toUtc('2026-12-12T23:00:00.000Z'),
      },
      {
        name: 'seven_day',
        id: 'seven_day',
        durationMs: 604_800_000,
        scope: { kind: 'account' },
        usedPercent: 94,
        resetsAt: toUtc('2026-12-15T00:00:00.000Z'),
      },
      {
        name: 'seven_day_sonnet',
        id: 'seven_day_sonnet',
        durationMs: 604_800_000,
        scope: { kind: 'model', name: 'Fable' },
        usedPercent: 100,
        resetsAt: toUtc('2026-12-15T00:00:00.000Z'),
      },
    ]);

    const codexWindows = parsed.codex?.accounts[0]?.usage?.windows;
    expect(codexWindows).toEqual([
      {
        name: 'codex:primary',
        id: 'codex:primary',
        durationMs: 18_000_000,
        scope: { kind: 'account' },
        usedPercent: 40,
        resetsAt: toUtc('2026-12-12T23:00:00.000Z'),
      },
      {
        name: 'codex:secondary',
        id: 'codex:secondary',
        durationMs: 604_800_000,
        scope: { kind: 'account' },
        usedPercent: 80,
        resetsAt: toUtc('2026-12-16T00:00:00.000Z'),
      },
    ]);
  });
});
