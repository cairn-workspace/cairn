import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineScriptWatchEventBody, MachineScriptWatchStartEvent } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createWorkspaceReclaimer,
  scriptWatchProtectedConversationIds,
} from '../src/engine/machine-oar-runner/workspace-reclaim.js';
import { ScriptWatches } from '../src/machine/script-watches.js';

const dirs: string[] = [];
const managers: ScriptWatches[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) await managers.pop()?.dispose();
  while (dirs.length > 0) rmSync(dirs.pop() ?? '', { recursive: true, force: true });
});

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

describe('daemon ScriptWatches (#9148)', () => {
  test('isolates noisy stdout/stderr/errors on non-matching probes and emits one redacted stdout-only summary on match', async () => {
    const dir = tempDir('cairn-sw-match-');
    const flag = join(dir, 'ready');
    const events: MachineScriptWatchEventBody[] = [];
    const manager = new ScriptWatches({
      home: dir,
      report: async (body) => {
        events.push(body);
      },
      log: () => {},
      minIntervalMs: 40,
    });
    managers.push(manager);

    const spec: MachineScriptWatchStartEvent = {
      type: 'machine.watch.script.start',
      watchId: 'watch-match-1',
      command: `if [ -f "${flag}" ]; then echo "NOISE_STDERR_OK" >&2; echo "first line"; echo "READY ghp_1234567890abcdefghijklmnopqrstuvwx"; exit 0; else echo "NOISE_STDERR_FAIL" >&2; echo "NOISE_STDOUT_FAIL"; exit 1; fi`,
      cwd: dir,
      intervalMs: 50,
      probeTimeoutMs: 2_000,
      deadlineAt: Date.now() + 10_000,
      maxConsecutiveErrors: 5,
    };
    await manager.start(spec);

    // Let several failing probes execute; zero events may be emitted.
    await new Promise((r) => setTimeout(r, 180));
    expect(events).toHaveLength(0);

    writeFileSync(flag, 'ok');
    const matched = await waitFor(() => events[0]);
    expect(events).toHaveLength(1);
    expect(matched.watchId).toBe('watch-match-1');
    expect(matched.outcome).toBe('matched');
    expect(matched.exitCode).toBe(0);
    expect(matched.probeCount).toBeGreaterThanOrEqual(2);
    expect(matched.summary).toContain('READY');
    expect(matched.summary).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwx');
    expect(matched.summary).not.toContain('NOISE_STDERR');
    expect(matched.summary).not.toContain('NOISE_STDOUT_FAIL');
    expect((matched.summary ?? '').length).toBeLessThanOrEqual(500);
    expect(manager.liveCount).toBe(0);
  });

  test('kills timed-out probes, discards raw output, and emits probe_error after maxConsecutiveErrors', async () => {
    const dir = tempDir('cairn-sw-err-');
    const events: MachineScriptWatchEventBody[] = [];
    const manager = new ScriptWatches({
      home: dir,
      report: async (body) => {
        events.push(body);
      },
      log: () => {},
      minIntervalMs: 30,
    });
    managers.push(manager);

    await manager.start({
      type: 'machine.watch.script.start',
      watchId: 'watch-timeout-probe',
      command: 'echo "SECRET_PARTIAL_OUT"; echo "SECRET_ERR" >&2; sleep 5',
      cwd: dir,
      intervalMs: 40,
      probeTimeoutMs: 120,
      deadlineAt: Date.now() + 10_000,
      maxConsecutiveErrors: 2,
    });

    const ev = await waitFor(() => events[0], 5_000);
    expect(events).toHaveLength(1);
    expect(ev.outcome).toBe('probe_error');
    expect(ev.probeCount).toBe(2);
    expect(ev.summary).toBeNull();
    expect(ev.reason).not.toContain('SECRET_PARTIAL_OUT');
    expect(ev.reason).not.toContain('SECRET_ERR');
    expect(manager.liveCount).toBe(0);
  });

  test('emits timeout at deadlineAt and respects immediate stop without emitting late wake', async () => {
    const dir = tempDir('cairn-sw-deadline-');
    const events: MachineScriptWatchEventBody[] = [];
    const manager = new ScriptWatches({
      home: dir,
      report: async (body) => {
        events.push(body);
      },
      log: () => {},
      minIntervalMs: 40,
    });
    managers.push(manager);

    await manager.start({
      type: 'machine.watch.script.start',
      watchId: 'watch-deadline-1',
      command: 'exit 1',
      cwd: dir,
      intervalMs: 60,
      probeTimeoutMs: 1_000,
      deadlineAt: Date.now() + 180,
      maxConsecutiveErrors: 5,
    });
    const ev = await waitFor(() => events[0], 3_000);
    expect(ev.outcome).toBe('timeout');
    expect(ev.summary).toBeNull();

    const flag = join(dir, 'late-flag');
    await manager.start({
      type: 'machine.watch.script.start',
      watchId: 'watch-cancel-1',
      command: `sleep 0.2 && test -f "${flag}"`,
      cwd: dir,
      intervalMs: 50,
      probeTimeoutMs: 1_000,
      deadlineAt: Date.now() + 5_000,
      maxConsecutiveErrors: 5,
    });
    await manager.stop('watch-cancel-1');
    writeFileSync(flag, '1');
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(flag)).toBe(true);
    expect(events.filter((e) => e.watchId === 'watch-cancel-1')).toHaveLength(0);
  });

  test('enforces expectStdoutRegex matching and does not leak regex misses', async () => {
    const dir = tempDir('cairn-sw-regex-');
    const stepFile = join(dir, 'step');
    writeFileSync(stepFile, 'pending');
    const events: MachineScriptWatchEventBody[] = [];
    const manager = new ScriptWatches({
      home: dir,
      report: async (body) => {
        events.push(body);
      },
      log: () => {},
      minIntervalMs: 30,
    });
    managers.push(manager);

    await manager.start({
      type: 'machine.watch.script.start',
      watchId: 'watch-regex-1',
      command: `cat "${stepFile}"`,
      cwd: dir,
      intervalMs: 40,
      probeTimeoutMs: 1_000,
      deadlineAt: Date.now() + 5_000,
      expectStdoutRegex: '^STATUS=READY$',
      maxConsecutiveErrors: 5,
    });
    await new Promise((r) => setTimeout(r, 140));
    expect(events).toHaveLength(0);

    writeFileSync(stepFile, 'log line\nSTATUS=READY\ntrailing');
    const ev = await waitFor(() => events[0]);
    expect(ev.outcome).toBe('matched');
    expect(ev.summary).toBe('STATUS=READY');
  });

  test('tracks activeCwds and protects watched workspaces from daemon reclamation until stopped', async () => {
    const root = tempDir('cairn-sw-reclaim-');
    const workspacesDir = join(root, 'workspaces');
    const watchedId = 'sess-watched';
    const otherId = 'sess-other';
    const watchedCwd = join(workspacesDir, watchedId, 'nested');
    mkdirSync(watchedCwd, { recursive: true });
    mkdirSync(join(workspacesDir, otherId), { recursive: true });

    const manager = new ScriptWatches({
      home: root,
      report: async () => {},
      log: () => {},
      minIntervalMs: 500,
    });
    managers.push(manager);

    await manager.start({
      type: 'machine.watch.script.start',
      watchId: 'watch-protect-1',
      command: 'exit 1',
      cwd: watchedCwd,
      intervalMs: 5_000,
      probeTimeoutMs: 1_000,
      deadlineAt: Date.now() + 30_000,
      maxConsecutiveErrors: 5,
    });

    expect(manager.activeCwds()).toEqual([watchedCwd]);
    expect([...scriptWatchProtectedConversationIds(workspacesDir, manager.activeCwds())]).toEqual([
      watchedId,
    ]);

    const stoppedFor: string[][] = [];
    const reclaimedCalls: string[][] = [];
    const reclaimer = createWorkspaceReclaimer({
      workspaces: {
        listConversationWorkspaces: () => [watchedId, otherId],
        listCachedProjectIds: () => [],
        reclaimFinished: async (input: { conversationIds: string[] }) => {
          reclaimedCalls.push(input.conversationIds);
          return input.conversationIds;
        },
        reclaimArchivedProjectRepos: async () => [],
        cleanupOrphans: async () => [],
      } as never,
      paths: { home: root, workspacesDir } as never,
      client: {
        reclaimableWorkspaces: async () => ({
          conversationIds: [watchedId, otherId],
          archivedProjectIds: [],
        }),
      } as never,
      machineId: 'm1',
      signal: new AbortController().signal,
      logger: { machine: () => {} } as never,
      activeSessionIds: new Set<string>(),
      portAllocator: { release: () => {} } as never,
      taskApps: {
        stopForWorkspaces: async (ids: string[]) => {
          stoppedFor.push(ids);
        },
        liveSessionIds: () => [],
      },
      scriptWatches: manager,
      isServerShutdown: () => false,
    });

    await reclaimer.reclaimFinishedWorkspaces();
    expect(stoppedFor).toEqual([[otherId]]);
    expect(reclaimedCalls).toEqual([[otherId]]);

    await manager.stop('watch-protect-1');
    expect(manager.activeCwds()).toEqual([]);

    await reclaimer.reclaimFinishedWorkspaces();
    expect(reclaimedCalls.at(-1)).toEqual([watchedId, otherId]);
  });
});
