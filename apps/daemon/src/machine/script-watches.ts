import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import {
  type MachineScriptWatchEventBody,
  type MachineScriptWatchStartEvent,
  redactSecrets,
  SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE,
  SCRIPT_PROBE_SUMMARY_MAX_CHARS,
} from '@cairn/shared';
import { ProcessTree, StepReaper } from './process-tree.js';

const SCRIPT_WATCH_TREE_ENV = 'CAIRN_SCRIPT_WATCH_TREE';
const SCRIPT_WATCH_OWNER_ENV = 'CAIRN_SCRIPT_WATCH_OWNER';
const KILL_GRACE_MS = 1_500;
const STDOUT_CAP_BYTES = 16 * 1024;
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'TZ', 'TMPDIR', 'TERM'] as const;

export interface ScriptWatchesOptions {
  readonly home: string;
  readonly report: (body: MachineScriptWatchEventBody) => Promise<unknown>;
  readonly log: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly minIntervalMs?: number;
}

interface ActiveWatch {
  readonly spec: MachineScriptWatchStartEvent;
  readonly startedAt: number;
  readonly regex: RegExp | null;
  readonly generation: number;
  cancelled: boolean;
  settled: boolean;
  probeCount: number;
  consecutiveErrors: number;
  timer: NodeJS.Timeout | null;
  killActive: (() => Promise<void>) | null;
}

function minimalProbeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  env.PATH ??= '/usr/local/bin:/usr/bin:/bin';
  Object.assign(env, extra);
  return env;
}

function extractConciseSummary(rawStdout: string, regex: RegExp | null): string | null {
  const cleaned = stripVTControlCharacters(rawStdout);
  const lines = cleaned
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  const chosen =
    regex !== null
      ? (lines.find((line) => regex.test(line)) ?? lines[lines.length - 1] ?? '')
      : (lines[lines.length - 1] ?? '');
  if (chosen === '') return null;
  const redacted = redactSecrets(chosen).value;
  const text = typeof redacted === 'string' ? redacted.trim() : chosen;
  if (text.length <= SCRIPT_PROBE_SUMMARY_MAX_CHARS) return text;
  return `${text.slice(0, SCRIPT_PROBE_SUMMARY_MAX_CHARS - 1)}…`;
}

export class ScriptWatches {
  private readonly watches = new Map<string, ActiveWatch>();
  private readonly owner: string;
  private readonly swept: Promise<unknown>;
  private generationSeq = 0;
  private disposed = false;
  private reporting: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ScriptWatchesOptions) {
    this.owner = createHash('sha256').update(options.home).digest('hex').slice(0, 24);
    this.swept = new StepReaper({ env: SCRIPT_WATCH_OWNER_ENV, value: this.owner }, KILL_GRACE_MS)
      .reap()
      .catch((error: unknown) =>
        options.log(`leftover script watches not cleared: ${String(error)}`),
      );
  }

  get liveCount(): number {
    return this.watches.size;
  }

  activeCwds(): string[] {
    const cwds = new Set<string>();
    for (const watch of this.watches.values()) {
      if (watch.cancelled || watch.settled) continue;
      if (watch.spec.cwd !== undefined && watch.spec.cwd !== '') {
        cwds.add(watch.spec.cwd);
      }
    }
    return [...cwds];
  }

  async start(event: MachineScriptWatchStartEvent): Promise<void> {
    await this.stop(event.watchId);
    await this.swept;
    if (this.disposed) return;
    if (this.watches.size >= SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE) {
      this.emit({
        watchId: event.watchId,
        deliveryId: `${event.watchId}:cap:${Date.now()}`,
        outcome: 'probe_error',
        probeCount: 0,
        elapsedMs: 0,
        exitCode: null,
        summary: null,
        reason: `runner reached concurrent script watch limit (${SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE})`,
      });
      return;
    }

    let regex: RegExp | null = null;
    if (event.expectStdoutRegex !== undefined) {
      try {
        regex = new RegExp(event.expectStdoutRegex, 'm');
      } catch {
        this.emit({
          watchId: event.watchId,
          deliveryId: `${event.watchId}:regex:${Date.now()}`,
          outcome: 'probe_error',
          probeCount: 0,
          elapsedMs: 0,
          exitCode: null,
          summary: null,
          reason: 'invalid expectStdoutRegex',
        });
        return;
      }
    }

    const generation = ++this.generationSeq;
    const watch: ActiveWatch = {
      spec: event,
      startedAt: Date.now(),
      regex,
      generation,
      cancelled: false,
      settled: false,
      probeCount: 0,
      consecutiveErrors: 0,
      timer: null,
      killActive: null,
    };
    this.watches.set(event.watchId, watch);
    this.schedule(watch, 0);
  }

  async stop(watchId: string): Promise<void> {
    const watch = this.watches.get(watchId);
    if (watch === undefined) return;
    this.watches.delete(watchId);
    watch.cancelled = true;
    watch.settled = true;
    if (watch.timer !== null) {
      clearTimeout(watch.timer);
      watch.timer = null;
    }
    const killer = watch.killActive;
    watch.killActive = null;
    if (killer !== null) await killer().catch(() => {});
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const ids = [...this.watches.keys()];
    await Promise.all(ids.map((id) => this.stop(id)));
    await this.reporting;
  }

  private isCurrent(watch: ActiveWatch): boolean {
    return (
      !this.disposed &&
      !watch.cancelled &&
      !watch.settled &&
      this.watches.get(watch.spec.watchId) === watch &&
      watch.generation === this.watches.get(watch.spec.watchId)?.generation
    );
  }

  private settleAndEmit(watch: ActiveWatch, body: MachineScriptWatchEventBody): void {
    if (!this.isCurrent(watch)) return;
    watch.settled = true;
    if (watch.timer !== null) {
      clearTimeout(watch.timer);
      watch.timer = null;
    }
    this.watches.delete(watch.spec.watchId);
    this.emit(body);
  }

  private schedule(watch: ActiveWatch, delayMs: number): void {
    if (!this.isCurrent(watch)) return;
    const remaining = watch.spec.deadlineAt - Date.now();
    if (remaining <= 0) {
      this.settleAndEmit(watch, {
        watchId: watch.spec.watchId,
        deliveryId: `${watch.spec.watchId}:timeout:${watch.generation}`,
        outcome: 'timeout',
        probeCount: watch.probeCount,
        elapsedMs: Math.max(0, Date.now() - watch.startedAt),
        exitCode: null,
        summary: null,
        reason: null,
      });
      return;
    }
    const wait = Math.min(Math.max(0, delayMs), remaining);
    watch.timer = setTimeout(() => {
      watch.timer = null;
      void this.runProbe(watch);
    }, wait);
    watch.timer.unref?.();
  }

  private async runProbe(watch: ActiveWatch): Promise<void> {
    if (!this.isCurrent(watch)) return;
    const remaining = watch.spec.deadlineAt - Date.now();
    if (remaining <= 0) {
      this.schedule(watch, 0);
      return;
    }
    const probeTimeoutMs = Math.min(watch.spec.probeTimeoutMs, remaining);
    watch.probeCount += 1;

    const result = await this.execOnce(watch, probeTimeoutMs);
    watch.killActive = null;
    if (!this.isCurrent(watch)) return;

    if (result.timedOut || result.spawnError !== null) {
      watch.consecutiveErrors += 1;
      if (watch.consecutiveErrors >= watch.spec.maxConsecutiveErrors) {
        const rawReason = result.timedOut
          ? `probe timed out after ${probeTimeoutMs}ms`
          : `probe failed to start${result.spawnCode !== null ? ` (${result.spawnCode})` : ''}`;
        const redacted = redactSecrets(rawReason).value;
        const reason = (typeof redacted === 'string' ? redacted : rawReason).slice(0, 500);
        this.settleAndEmit(watch, {
          watchId: watch.spec.watchId,
          deliveryId: `${watch.spec.watchId}:error:${watch.generation}:${watch.probeCount}`,
          outcome: 'probe_error',
          probeCount: watch.probeCount,
          elapsedMs: Math.max(0, Date.now() - watch.startedAt),
          exitCode: null,
          summary: null,
          reason,
        });
        return;
      }
      this.schedule(watch, Math.max(this.options.minIntervalMs ?? 0, watch.spec.intervalMs));
      return;
    }

    // Valid completed execution resets consecutive infrastructure error streak.
    watch.consecutiveErrors = 0;

    const matched =
      result.exitCode === 0 && (watch.regex === null || watch.regex.test(result.stdout));
    if (matched) {
      this.settleAndEmit(watch, {
        watchId: watch.spec.watchId,
        deliveryId: `${watch.spec.watchId}:matched:${watch.generation}:${watch.probeCount}`,
        outcome: 'matched',
        probeCount: watch.probeCount,
        elapsedMs: Math.max(0, Date.now() - watch.startedAt),
        exitCode: result.exitCode,
        summary: extractConciseSummary(result.stdout, watch.regex),
        reason: null,
      });
      return;
    }

    this.schedule(watch, Math.max(this.options.minIntervalMs ?? 0, watch.spec.intervalMs));
  }

  private execOnce(
    watch: ActiveWatch,
    timeoutMs: number,
  ): Promise<{
    exitCode: number | null;
    stdout: string;
    timedOut: boolean;
    spawnError: string | null;
    spawnCode: string | null;
  }> {
    return new Promise((resolve) => {
      const runId = randomUUID();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let timedOut = false;
      let spawnError: string | null = null;
      let spawnCode: string | null = null;
      let settled = false;
      let child: ChildProcess;

      const killProcess = async () => {
        const pid = child.pid;
        if (pid === undefined) return;
        if (process.platform === 'win32') {
          await new Promise<void>((res) => {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            })
              .once('error', () => res())
              .once('close', () => res());
          });
        } else {
          await new ProcessTree(pid, { env: SCRIPT_WATCH_TREE_ENV, value: runId }, KILL_GRACE_MS)
            .kill()
            .catch(() => {});
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
      };

      try {
        child = spawn(watch.spec.command, {
          cwd: watch.spec.cwd ?? this.options.home,
          shell: true,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: minimalProbeEnv({
            [SCRIPT_WATCH_TREE_ENV]: runId,
            [SCRIPT_WATCH_OWNER_ENV]: this.owner,
          }),
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        resolve({
          exitCode: null,
          stdout: '',
          timedOut: false,
          spawnError: error instanceof Error ? error.message : String(error),
          spawnCode: typeof code === 'string' && code !== '' ? code : null,
        });
        return;
      }

      watch.killActive = killProcess;

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = Buffer.concat(chunks, totalBytes).toString('utf8');
        resolve({ exitCode, stdout, timedOut, spawnError, spawnCode });
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        if (totalBytes >= STDOUT_CAP_BYTES) return;
        const remaining = STDOUT_CAP_BYTES - totalBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        totalBytes += slice.byteLength;
      });
      // Drain and discard stderr unconditionally so noisy error output never blocks or leaks.
      child.stderr?.on('data', () => {});
      child.once('error', (error) => {
        const code = (error as NodeJS.ErrnoException)?.code;
        spawnError = error.message;
        spawnCode = typeof code === 'string' && code !== '' ? code : null;
        finish(null);
      });
      child.once('close', (code) => {
        finish(code);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        void killProcess().finally(() => finish(null));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  private emit(body: MachineScriptWatchEventBody): void {
    this.reporting = this.reporting
      .then(() => {
        if (this.disposed || this.options.signal?.aborted) return;
        return this.options.report(body);
      })
      .catch((error: unknown) => {
        if (this.disposed || this.options.signal?.aborted) return;
        this.options.log(`script watch report failed: ${String(error)}`);
      });
  }
}
