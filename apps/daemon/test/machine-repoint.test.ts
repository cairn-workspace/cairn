import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createRunnerStreamHandlers } from '../src/engine/machine-oar-runner/stream-handlers.js';
import { createOarWorkerStreamEventHandler } from '../src/engine/oar/worker-stream-events.js';
import { loadDaemonConfig } from '../src/machine/config.js';
import { loadMachineJson, saveMachineJson, statePaths } from '../src/machine/state.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-repoint-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('machine.repoint & stale --server override', () => {
  test('loadDaemonConfig honors repointed machine.json when --server matches repointedFrom', () => {
    const home = makeTempHome();
    const paths = statePaths(home);
    saveMachineJson(paths, {
      machineId: 'm-new',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://new-server.tail.ts.net:8787',
      repointedFrom: 'http://old-server.local:8787',
    });

    const overridden = loadDaemonConfig({ home, serverUrl: 'http://old-server.local:8787/' }, {});
    expect(overridden.serverUrl).toBe('http://new-server.tail.ts.net:8787');

    const freshExplicit = loadDaemonConfig(
      { home, serverUrl: 'http://brand-new.example.com:8787' },
      {},
    );
    expect(freshExplicit.serverUrl).toBe('http://brand-new.example.com:8787');
  });

  test('stream handler persists new machine.json with repointedFrom and invokes onRepoint', async () => {
    const home = makeTempHome();
    const paths = statePaths(home);
    const onRepoint = vi.fn();
    const logs: string[] = [];
    const controller = new AbortController();

    const handlers = createRunnerStreamHandlers({
      paths,
      logger: {
        supervisor: () => {},
        machine: (line) => logs.push(line),
        step: () => {},
        workspace: () => {},
        recover: () => {},
        wake: () => {},
        mcp: () => {},
        skills: () => {},
        gate: () => {},
        trust: () => {},
        raw: () => {},
        prefixed: () => {},
      },
      signal: controller.signal,
      machineId: 'm-old',
      serverUrl: 'http://old-server.local:8787/',
      authHeader: () => 'Bearer old',
      client: { reportWorktrees: async () => ({}) } as never,
      desktop: {} as never,
      taskApps: { liveCount: 0 } as never,
      machineTools: {} as never,
      accounts: {} as never,
      accountProber: { probe: async () => undefined, markDirty: () => {} },
      probeCapabilities: async () => ({}),
      presence: {
        triggerPresenceIfConnected: () => {},
        recordRuntimeInstallProgress: () => {},
      } as never,
      onRepoint,
    });

    const dispatch = createOarWorkerStreamEventHandler({
      dispatcher: {
        enqueue: () => {},
        input: () => {},
        abort: () => {},
        dispose: async () => {},
        stopTask: () => {},
      },
      onRepoint: handlers.callbacks.onRepoint,
    });

    dispatch({
      type: 'machine.repoint',
      serverUrl: 'https://new-server.tail.ts.net:8787/',
      machineId: 'm-new',
      token: 'b'.repeat(64),
      teamId: 'team-new',
    });

    await vi.waitFor(() => {
      expect(onRepoint).toHaveBeenCalledTimes(1);
    });

    expect(loadMachineJson(paths)).toEqual({
      machineId: 'm-new',
      token: 'b'.repeat(64),
      teamId: 'team-new',
      serverUrl: 'https://new-server.tail.ts.net:8787',
      repointedFrom: 'http://old-server.local:8787',
    });
    expect(logs.some((line) => line.includes('repointed'))).toBe(true);
  });

  test('stream handler rejects non-http(s) repoint serverUrl without overwriting machine.json', async () => {
    const home = makeTempHome();
    const paths = statePaths(home);
    saveMachineJson(paths, {
      machineId: 'm-old',
      token: 'c'.repeat(64),
      teamId: 'team-old',
      serverUrl: 'http://old-server.local:8787',
    });
    const onRepoint = vi.fn();

    const handlers = createRunnerStreamHandlers({
      paths,
      logger: {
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
        raw: () => {},
        prefixed: () => {},
      },
      signal: new AbortController().signal,
      machineId: 'm-old',
      serverUrl: 'http://old-server.local:8787',
      authHeader: () => 'Bearer old',
      client: { reportWorktrees: async () => ({}) } as never,
      desktop: {} as never,
      taskApps: { liveCount: 0 } as never,
      machineTools: {} as never,
      accounts: {} as never,
      accountProber: { probe: async () => undefined, markDirty: () => {} },
      probeCapabilities: async () => ({}),
      presence: {
        triggerPresenceIfConnected: () => {},
        recordRuntimeInstallProgress: () => {},
      } as never,
      onRepoint,
    });

    await handlers.callbacks.onRepoint?.({
      type: 'machine.repoint',
      serverUrl: 'ftp://bad.example.com:21',
      machineId: 'm-new',
      token: 'd'.repeat(64),
      teamId: 'team-new',
    });

    expect(onRepoint).not.toHaveBeenCalled();
    expect(loadMachineJson(paths)?.machineId).toBe('m-old');
  });
});
