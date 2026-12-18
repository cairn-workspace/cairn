import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type StreamRecordInput, SYSTEM_INPUT } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type OarRuntimeClient,
  type OarSessionTerminal,
  runOarWorkerSession,
} from '../src/adapter.js';
import type { OarStreamRecordPart } from '../src/stream-mapper.js';
import { detectOutOfWorktreeAccess } from '../src/worktree-boundary.js';

describe('worktree boundary runtime enforcement (s115 root cause)', () => {
  const temps: string[] = [];

  afterEach(() => {
    for (const dir of temps.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempFixture(): { worktreeDir: string; foreignCheckout: string; neutralDir: string } {
    const root = mkdtempSync(join(tmpdir(), 'cairn-wt-boundary-'));
    temps.push(root);
    const worktreeDir = join(root, 'workspaces', 'sess-1');
    const foreignCheckout = join(root, 'foreign-repo');
    const neutralDir = join(root, 'scratch-tmp');
    mkdirSync(worktreeDir, { recursive: true });
    mkdirSync(join(foreignCheckout, '.git'), { recursive: true });
    mkdirSync(neutralDir, { recursive: true });
    writeFileSync(join(worktreeDir, '.git'), 'gitdir: ../foreign-repo/.git/worktrees/sess-1\n');
    return { worktreeDir, foreignCheckout, neutralDir };
  }

  test('detects bash and file tool calls reaching into forbiddenRoots or another git checkout', () => {
    const { worktreeDir, foreignCheckout, neutralDir } = makeTempFixture();
    const boundary = { worktreeCwd: worktreeDir, forbiddenRoots: [foreignCheckout] };

    expect(
      detectOutOfWorktreeAccess(
        {
          at: 1,
          kind: 'tool',
          payload: {
            stage: 'started',
            tool: 'bash',
            input: { command: `cd ${foreignCheckout} && git status` },
          },
        },
        boundary,
      ),
    ).toEqual({
      tool: 'bash',
      path: foreignCheckout,
      worktreeCwd: worktreeDir,
    });

    // Allowed: inside assigned worktree
    expect(
      detectOutOfWorktreeAccess(
        {
          at: 2,
          kind: 'tool',
          payload: {
            stage: 'started',
            tool: 'read',
            input: { path: join(worktreeDir, 'README.md') },
          },
        },
        boundary,
      ),
    ).toBeNull();

    // Allowed: neutral non-git directory (e.g. /tmp scratch)
    expect(
      detectOutOfWorktreeAccess(
        {
          at: 3,
          kind: 'tool',
          payload: {
            stage: 'started',
            tool: 'bash',
            input: { command: `cat ${join(neutralDir, 'notes.txt')}` },
          },
        },
        boundary,
      ),
    ).toBeNull();
  });

  test('walks ancestor directories to detect nested files in foreign git checkouts, honors toolName fallback, and parses JSON-encoded string inputs', () => {
    const { worktreeDir, foreignCheckout } = makeTempFixture();
    const nestedDir = join(foreignCheckout, 'packages', 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const nestedFile = join(nestedDir, 'index.ts');
    writeFileSync(nestedFile, 'export const x = 1;\n');

    expect(
      detectOutOfWorktreeAccess(
        {
          at: 10,
          kind: 'tool',
          payload: {
            stage: 'input',
            toolName: 'edit_file',
            input: { path: nestedFile },
          },
        },
        { worktreeCwd: worktreeDir },
      ),
    ).toEqual({
      tool: 'edit_file',
      path: nestedFile,
      worktreeCwd: worktreeDir,
    });

    const escapedJsonInput = JSON.stringify({ path: nestedFile }).replaceAll('/', '\\u002f');
    expect(
      detectOutOfWorktreeAccess(
        {
          at: 11,
          kind: 'tool',
          payload: {
            stage: 'started',
            input: escapedJsonInput,
          },
        },
        { worktreeCwd: worktreeDir },
      ),
    ).toEqual({
      tool: 'tool',
      path: nestedFile,
      worktreeCwd: worktreeDir,
    });
  });

  test('runOarWorkerSession records a boundary violation and steers the live worker back to its worktree', async () => {
    const { worktreeDir, foreignCheckout } = makeTempFixture();
    const delivered: Array<{ input: string; when?: string; origin?: unknown }> = [];
    const prompted: unknown[] = [];
    const appended: StreamRecordInput[] = [];
    let emitParts!: (parts: readonly OarStreamRecordPart[], terminal?: OarSessionTerminal) => void;

    const runtimeClient: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/pi',
        version: 'test',
      }),
      openSession: async () => ({
        id: 'rt-boundary-1',
        rawEvents: () => () => {},
        streamParts: (observer) => {
          emitParts = observer;
          return () => {};
        },
        prompt: async (_input, opts) => {
          prompted.push(opts?.origin);
          emitParts([
            {
              at: 10,
              kind: 'tool',
              payload: {
                stage: 'started',
                tool: 'bash',
                input: { command: `cd ${foreignCheckout} && git worktree list` },
              },
            },
          ]);
          // Duplicate violation on the same path should not spam a second steer.
          emitParts([
            {
              at: 11,
              kind: 'tool',
              payload: {
                stage: 'started',
                tool: 'bash',
                input: { command: `git -C ${foreignCheckout} status` },
              },
            },
          ]);
          emitParts([], { status: 'completed' });
          return { kind: 'accepted' };
        },
        deliver: async (input, opts) => {
          delivered.push({
            input,
            ...(opts?.when !== undefined ? { when: opts.when } : {}),
            origin: opts?.origin,
          });
          return {
            landed: 'steered',
            inputId: `steer-${delivered.length}`,
            result: { kind: 'accepted' },
          };
        },
        abort: async () => ({ kind: 'accepted' }),
        dispose: async () => {},
      }),
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-boundary-live',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'The quota wait is over. Resume the work you paused.',
        promptOrigin: SYSTEM_INPUT.quotaResumed,
        cwd: worktreeDir,
        worktreeBoundary: {
          worktreeCwd: worktreeDir,
          forbiddenRoots: [foreignCheckout],
        },
      },
      {
        createClient: () => runtimeClient,
        append: async (req) => {
          appended.push(...req.records);
          return {
            sessionId: req.sessionId,
            runEpoch: req.runEpoch,
            accepted: req.records.length,
            duplicates: 0,
            lastGlobalSeq: appended.length,
          };
        },
        reportStatus: async () => ({}),
      },
    );

    expect(result.status).toBe('completed');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.when).toBe('now');
    expect(delivered[0]?.input).toContain(foreignCheckout);
    expect(delivered[0]?.input).toContain(worktreeDir);
    expect(delivered[0]?.origin).toEqual({ kind: 'automation', source: 'worktree-boundary' });
    expect(prompted).toEqual([{ kind: 'automation', source: 'quota-resumed' }]);
    expect(
      appended.some(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: unknown }).event === 'worktree_boundary_violation' &&
          (r.payload as { path?: unknown }).path === foreignCheckout,
      ),
    ).toBe(true);
  });
});
