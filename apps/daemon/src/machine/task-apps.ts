import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import {
  isTaskAppLive,
  type MachineAppStartEvent,
  sleep,
  TASK_APP_IDLE_MS,
  TASK_APP_LINE_MAX,
  TASK_APP_OUTPUT_LINES,
  type TaskAppFailure,
  type TaskAppReport,
  type TaskAppStep,
  type TaskAppsReportBody,
} from '@cairn/shared';
import { type WorkspacePortAllocator, worktreePortEnv } from '../workspace/port-allocator.js';
import { childEnv } from './child-env.js';
import { ProcessTree, StepReaper } from './process-tree.js';
import { readAppIcon } from './task-app-icon.js';

const APP_TREE_ENV = 'CAIRN_APP_TREE';
const APP_OWNER_ENV = 'CAIRN_APP_OWNER';
const KILL_GRACE_MS = 2_000;
const READY_POLL_MS = 250;
const READY_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 2_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const ERROR_LINE = /\b[A-Za-z]*(?:Error|Exception)\b\s*[:[]|\berror\b[: ]|not found|EADDRINUSE/i;

class Output {
  private lines: string[] = [];
  private partial = '';

  add(chunk: Buffer | string): void {
    const parts = (this.partial + stripVTControlCharacters(chunk.toString())).split(/\r?\n|\r/);
    this.partial = (parts.pop() ?? '').slice(-TASK_APP_LINE_MAX);
    for (const part of parts) this.keep(part);
  }

  private keep(line: string): void {
    if (line.trim() === '') return;
    this.lines.push(line.trimEnd().slice(0, TASK_APP_LINE_MAX));
    if (this.lines.length > TASK_APP_OUTPUT_LINES) this.lines.shift();
  }

  tail(): string[] {
    const rest = this.partial.trim() === '' ? [] : [this.partial.trimEnd()];
    return [...this.lines, ...rest].slice(-TASK_APP_OUTPUT_LINES);
  }

  reason(): string | null {
    const said = this.tail().filter((line) => !line.startsWith('$ '));
    return (said.find((line) => ERROR_LINE.test(line)) ?? said.at(-1))?.trim() ?? null;
  }
}

interface RunningProcess {
  readonly exited: Promise<number | null>;
  hasExited: () => boolean;
  kill: () => Promise<void>;
}

interface LiveApp {
  readonly event: MachineAppStartEvent;
  readonly output: Output;
  state: Pick<TaskAppReport, 'status' | 'step' | 'port' | 'failure' | 'icon'>;
  process: RunningProcess | null;
  idle: NodeJS.Timeout | null;
  stopping: Promise<void> | null;
}

export interface TaskAppsOptions {
  readonly home: string;
  readonly ports: Pick<WorkspacePortAllocator, 'allocate' | 'release'>;
  readonly report: (body: TaskAppsReportBody) => Promise<unknown>;
  readonly log: (line: string) => void;
  readonly idleMs?: number;
  readonly readyTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

const portKey = (todoId: string): string => `app:${todoId}`;

async function answers(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://localhost:${port}/`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

async function within<T>(work: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export class TaskApps {
  private readonly apps = new Map<string, LiveApp>();
  private readonly owner: string;
  private readonly swept: Promise<unknown>;
  private sending: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: TaskAppsOptions) {
    this.owner = createHash('sha256').update(options.home).digest('hex').slice(0, 24);
    this.swept = new StepReaper({ env: APP_OWNER_ENV, value: this.owner }, KILL_GRACE_MS)
      .reap()
      .catch((error: unknown) => options.log(`leftover web apps not cleared: ${String(error)}`));
  }

  get liveCount(): number {
    return [...this.apps.values()].filter((app) => isTaskAppLive(app.state.status)).length;
  }

  liveSessionIds(): string[] {
    return [...this.apps.values()]
      .filter((app) => isTaskAppLive(app.state.status))
      .map((app) => app.event.sessionId);
  }

  output(todoId: string): string[] {
    return this.apps.get(todoId)?.output.tail() ?? [];
  }

  reportAll(): void {
    this.send({ apps: [...this.apps.values()].map((app) => this.reportOf(app)), complete: true });
  }

  async start(event: MachineAppStartEvent): Promise<void> {
    await this.end(event.todoId, null);
    await this.swept;
    if (this.disposed) return;
    const app: LiveApp = {
      event,
      output: new Output(),
      state: { status: 'starting' },
      process: null,
      idle: null,
      stopping: null,
    };
    this.apps.set(event.todoId, app);
    if (!existsSync(event.app.cwd)) return this.settle(app, { status: 'gone' });
    this.keep(event.todoId);
    try {
      await this.run(app);
    } catch (error) {
      app.output.add(`${error instanceof Error ? error.message : String(error)}\n`);
      await this.fail(app, 'exited');
    }
  }

  keep(todoId: string): void {
    const app = this.apps.get(todoId);
    if (app === undefined || !isTaskAppLive(app.state.status)) return;
    if (app.idle !== null) clearTimeout(app.idle);
    app.idle = setTimeout(() => {
      if (this.apps.get(todoId) === app) void this.stop(todoId);
    }, this.options.idleMs ?? TASK_APP_IDLE_MS);
    app.idle.unref();
  }

  stop(todoId: string): Promise<void> {
    return this.end(todoId, 'stopped');
  }

  async stopForWorkspaces(sessionIds: readonly string[]): Promise<void> {
    const gone = [...this.apps.values()].filter((app) => sessionIds.includes(app.event.sessionId));
    await Promise.all(gone.map((app) => this.end(app.event.todoId, 'gone')));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.apps.keys()].map((todoId) => this.end(todoId, null)));
    await this.sending;
  }

  private current(app: LiveApp): boolean {
    return this.apps.get(app.event.todoId) === app && app.stopping === null;
  }

  private async run(app: LiveApp): Promise<void> {
    const { command, setup } = app.event.app;
    const ports = await this.options.ports.allocate(portKey(app.event.todoId));
    if (!this.current(app)) return;
    const env = worktreePortEnv(ports);
    if (setup !== undefined) {
      this.step(app, 'setup');
      const installing = this.spawn(app, setup, env);
      app.process = installing;
      const code = await within(installing.exited, SETUP_TIMEOUT_MS);
      if (!this.current(app)) return;
      if (code !== 0) return this.fail(app, 'setup');
    }
    this.step(app, 'start');
    const running = this.spawn(app, command, env);
    app.process = running;
    const deadline = Date.now() + (this.options.readyTimeoutMs ?? READY_TIMEOUT_MS);
    while (!(await answers(ports.base))) {
      if (!this.current(app)) return;
      if (running.hasExited()) return this.fail(app, 'exited');
      if (Date.now() >= deadline) return this.fail(app, 'timeout');
      await sleep(READY_POLL_MS);
    }
    if (!this.current(app)) return;
    if (running.hasExited()) return this.fail(app, 'exited');
    app.state = { status: 'running', port: ports.base };
    this.tell(app);
    void running.exited.then(() => {
      if (this.current(app)) void this.fail(app, 'crashed');
    });
    const icon = await readAppIcon(ports.base);
    if (icon === undefined || !this.current(app) || app.state.status !== 'running') return;
    app.state = { ...app.state, icon };
    this.tell(app);
  }

  private spawn(app: LiveApp, command: string, ports: NodeJS.ProcessEnv): RunningProcess {
    const run = randomUUID();
    app.output.add(`$ ${command}\n`);
    const child: ChildProcess = spawn(command, {
      cwd: app.event.app.cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv({
        ...ports,
        BROWSER: 'none',
        FORCE_COLOR: '0',
        [APP_TREE_ENV]: run,
        [APP_OWNER_ENV]: this.owner,
      }),
    });
    child.stdout?.on('data', (chunk: Buffer) => app.output.add(chunk));
    child.stderr?.on('data', (chunk: Buffer) => app.output.add(chunk));
    let ended = false;
    const exited = new Promise<number | null>((resolve) => {
      child.once('error', (error) => {
        app.output.add(`${error.message}\n`);
        ended = true;
        resolve(null);
      });
      child.once('close', (code) => {
        ended = true;
        resolve(code);
      });
    });
    return {
      exited,
      hasExited: () => ended || child.exitCode !== null || child.signalCode !== null,
      kill: async () => {
        const { pid } = child;
        if (pid === undefined) return;
        if (process.platform === 'win32') {
          await new Promise<void>((resolve) => {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            })
              .once('error', () => resolve())
              .once('close', () => resolve());
          });
        } else {
          await new ProcessTree(pid, { env: APP_TREE_ENV, value: run }, KILL_GRACE_MS).kill();
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
      },
    };
  }

  private step(app: LiveApp, step: TaskAppStep): void {
    app.state = { status: 'starting', step };
    this.tell(app);
  }

  private async fail(app: LiveApp, kind: TaskAppFailure['kind']): Promise<void> {
    if (!this.current(app)) return;
    app.stopping = this.clear(app);
    await app.stopping;
    this.settle(app, {
      status: 'failed',
      failure: { kind, reason: app.output.reason(), output: app.output.tail() },
    });
  }

  private async end(todoId: string, status: 'stopped' | 'gone' | null): Promise<void> {
    const app = this.apps.get(todoId);
    if (app === undefined) return;
    const wasLive = isTaskAppLive(app.state.status);
    app.stopping ??= this.clear(app);
    await app.stopping;
    if (status !== null && (wasLive || status === 'gone')) this.settle(app, { status });
    if (status === null && this.apps.get(todoId) === app) this.apps.delete(todoId);
  }

  private async clear(app: LiveApp): Promise<void> {
    if (app.idle !== null) clearTimeout(app.idle);
    await app.process?.kill();
    this.options.ports.release(portKey(app.event.todoId));
  }

  private settle(app: LiveApp, state: LiveApp['state']): void {
    if (this.apps.get(app.event.todoId) !== app) return;
    app.state = state;
    this.tell(app);
  }

  private reportOf(app: LiveApp): TaskAppReport {
    return { todoId: app.event.todoId, startedAt: app.event.startedAt, ...app.state };
  }

  private tell(app: LiveApp): void {
    this.send({ apps: [this.reportOf(app)], complete: false });
  }

  private send(body: TaskAppsReportBody): void {
    this.sending = this.sending
      .then(() => {
        if (this.disposed || this.options.signal?.aborted) return;
        return this.options.report(body);
      })
      .catch((error: unknown) => {
        if (this.disposed || this.options.signal?.aborted) return;
        this.options.log(`web app report failed: ${String(error)}`);
      });
  }
}
