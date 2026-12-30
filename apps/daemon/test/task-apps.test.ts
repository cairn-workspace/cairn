import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineAppStartEvent, TaskAppReport } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TaskApps, type TaskAppsOptions } from '../src/machine/task-apps.js';
import { WorkspacePortAllocator } from '../src/workspace/port-allocator.js';

const SERVER = `
const http = require('node:http');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('node:fs').writeFileSync('pids.json', JSON.stringify([process.pid, child.pid]));
http.createServer((_, res) => res.end('hello')).listen(process.env.PORT, () => console.log('listening'));
`;

let dir: string;
let manager: TaskApps;
let reports: TaskAppReport[];
let ports: WorkspacePortAllocator;

const make = (options: Partial<TaskAppsOptions> = {}): TaskApps =>
  new TaskApps({
    home: dir,
    ports,
    report: async (body) => {
      reports.push(...body.apps);
    },
    log: () => {},
    ...options,
  });

const event = (app: Partial<MachineAppStartEvent['app']> = {}): MachineAppStartEvent => ({
  type: 'machine.app.start',
  todoId: 't1',
  sessionId: 's1',
  startedAt: 5,
  app: { name: 'Shop', command: `"${process.execPath}" server.cjs`, cwd: dir, ...app },
});

const pids = async (): Promise<number[]> => {
  const { readFileSync } = await import('node:fs');
  return JSON.parse(readFileSync(join(dir, 'pids.json'), 'utf8')) as number[];
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const last = (): TaskAppReport | undefined => reports.at(-1);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cairn-task-app-'));
  writeFileSync(join(dir, 'server.cjs'), SERVER);
  reports = [];
  ports = new WorkspacePortAllocator();
  manager = make();
});

afterEach(async () => {
  await manager.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe('TaskApps', () => {
  test('starts the app, answers on the reported port, and stop leaves no process', async () => {
    await manager.start(event({ setup: 'echo installed' }));
    expect(reports.map((report) => report.step ?? report.status)).toEqual([
      'setup',
      'start',
      'running',
    ]);
    const port = last()?.port;
    expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe('hello');
    const running = await pids();
    expect(running.every(alive)).toBe(true);

    await manager.stop('t1');
    await vi.waitFor(() => expect(last()?.status).toBe('stopped'));
    await vi.waitFor(() => expect(running.some(alive)).toBe(false));
    expect(manager.liveCount).toBe(0);
  });

  test('reports the icon of the app once it runs', async () => {
    const icon = 'data:image/svg+xml;base64,PHN2Zy8+';
    writeFileSync(
      join(dir, 'server.cjs'),
      SERVER.replace("'hello'", `'<link rel="icon" href="${icon}">'`),
    );
    await manager.start(event());
    await vi.waitFor(() => expect(last()).toMatchObject({ status: 'running', icon }));
    await manager.stop('t1');
  });

  test('a start command that breaks reports the reason and the last lines', async () => {
    await manager.start(event({ command: 'echo "Error: no such table: orders" >&2; exit 1' }));
    await vi.waitFor(() => expect(last()?.status).toBe('failed'));
    expect(last()?.failure).toMatchObject({
      kind: 'exited',
      reason: 'Error: no such table: orders',
    });
    expect(last()?.failure?.output).toContain('Error: no such table: orders');
  });

  test('a failing setup never reaches the start step', async () => {
    await manager.start(event({ setup: 'exit 3' }));
    await vi.waitFor(() => expect(last()?.failure?.kind).toBe('setup'));
    expect(reports.some((report) => report.step === 'start')).toBe(false);
  });

  test('an app that never answers times out and is stopped', async () => {
    await manager.dispose();
    manager = make({ readyTimeoutMs: 600 });
    writeFileSync(
      join(dir, 'server.cjs'),
      "require('node:fs').writeFileSync('pids.json', JSON.stringify([process.pid])); setInterval(() => {}, 1000);",
    );
    await manager.start(event());
    await vi.waitFor(() => expect(last()?.failure?.kind).toBe('timeout'));
    expect((await pids()).some(alive)).toBe(false);
  });

  test('stops by itself when nobody keeps it, and keep postpones that', async () => {
    await manager.dispose();
    manager = make({ idleMs: 1_500 });
    await manager.start(event());
    const started = Date.now();
    manager.keep('t1');
    await vi.waitFor(() => expect(last()?.status).toBe('stopped'), { timeout: 6_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
  });

  test('two starts at once leave one app that keep still holds', async () => {
    await manager.dispose();
    manager = make({ idleMs: 700 });
    await Promise.all([manager.start(event()), manager.start({ ...event(), startedAt: 6 })]);
    expect(manager.liveCount).toBe(1);
    for (let turn = 0; turn < 10; turn += 1) {
      manager.keep('t1');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(manager.liveCount).toBe(1);
    expect(last()).toMatchObject({ startedAt: 6, status: 'running' });
  });

  test('a crash after it ran turns into a failure', async () => {
    await manager.start(event());
    process.kill((await pids())[0] as number, 'SIGKILL');
    await vi.waitFor(() => expect(last()?.failure?.kind).toBe('crashed'), { timeout: 5_000 });
  });

  test('dispose and a reclaimed worktree both end the processes', async () => {
    await manager.start(event());
    const first = await pids();
    await manager.stopForWorkspaces(['s1']);
    await vi.waitFor(() => expect(last()?.status).toBe('gone'));
    expect(first.some(alive)).toBe(false);

    await manager.start(event());
    const second = await pids();
    await manager.dispose();
    expect(second.some(alive)).toBe(false);
  });

  test('stop during start ends as stopped', async () => {
    const starting = manager.start(event({ setup: 'sleep 30' }));
    await vi.waitFor(() => expect(last()?.step).toBe('setup'));
    await manager.stop('t1');
    await starting;
    await vi.waitFor(() => expect(last()?.status).toBe('stopped'));
  });

  test('a new runner of the same home clears what a crashed one left', async () => {
    await manager.start(event());
    const left = await pids();
    const next = make();
    await next.start({ ...event({ command: 'exit 1' }), todoId: 't2' });
    expect(left.some(alive)).toBe(false);
    await next.dispose();
  });

  test('a missing folder reports gone', async () => {
    await manager.start(event({ cwd: join(dir, 'nope') }));
    await vi.waitFor(() => expect(last()?.status).toBe('gone'));
  });

  test('leaves no timer that would keep a quitting runner alive', async () => {
    const held = new Set<unknown>();
    const set = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
      const timer = set(run, ms);
      if (ms > 60_000) held.add(timer);
      return timer;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      held.delete(timer);
      clear(timer);
    });
    await manager.start(event({ setup: 'echo installed' }));
    await manager.dispose();
    vi.restoreAllMocks();
    expect(held.size).toBe(0);
  });

  test('suppresses expected shutdown AbortError logs while keeping live report errors visible (#7764)', async () => {
    const logs: string[] = [];
    const controller = new AbortController();
    let calls = 0;
    const aborting = new TaskApps({
      home: join(dir, 'abort-home'),
      ports: new WorkspacePortAllocator(),
      signal: controller.signal,
      log: (line) => logs.push(line),
      report: () => {
        calls += 1;
        if (controller.signal.aborted) {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          return Promise.reject(err);
        }
        return new Promise((_resolve, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => {
              const err = new Error('This operation was aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      },
    });

    aborting.reportAll();
    await vi.waitFor(() => expect(calls).toBe(1));
    controller.abort();
    aborting.reportAll();
    await aborting.dispose();
    expect(calls).toBe(1);
    expect(logs).toEqual([]);

    const liveLogs: string[] = [];
    const live = new TaskApps({
      home: join(dir, 'live-home'),
      ports: new WorkspacePortAllocator(),
      signal: new AbortController().signal,
      log: (line) => liveLogs.push(line),
      report: () => Promise.reject(new Error('network down')),
    });
    live.reportAll();
    await vi.waitFor(() => expect(liveLogs.length).toBe(1));
    expect(liveLogs[0]).toContain('web app report failed: Error: network down');
    await live.dispose();
  });
});
