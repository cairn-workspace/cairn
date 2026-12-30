import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface RunnerDrainReporter {
  report(count: number): void;
  dispose(): void;
}

export interface RunnerDrainReporterOptions {
  readonly send?: ((msg: { type: 'in_flight'; count: number }) => void) | null;
  readonly filePath?: string;
  readonly pid?: number;
}

function normalizeCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

export function createRunnerDrainReporter(
  options: RunnerDrainReporterOptions = {},
): RunnerDrainReporter {
  const pid = options.pid ?? process.pid;
  const filePath = options.filePath ?? process.env.CAIRN_RUNNER_DRAIN_FILE?.trim() ?? '';
  const sendFn =
    options.send === null
      ? undefined
      : (options.send ??
        (typeof process.send === 'function'
          ? (msg: { type: 'in_flight'; count: number }) => {
              process.send?.(msg);
            }
          : undefined));

  let lastCount = -1;

  const writeFallback = (count: number): void => {
    if (!filePath) return;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp.${pid}`;
      writeFileSync(
        tmp,
        `${JSON.stringify({ pid, count, updatedAt: Date.now() })}
`,
        {
          encoding: 'utf8',
          mode: 0o600,
        },
      );
      renameSync(tmp, filePath);
    } catch {
      return;
    }
  };

  const report = (rawCount: number): void => {
    const count = normalizeCount(rawCount);
    if (count === lastCount) return;
    lastCount = count;
    if (sendFn !== undefined) {
      try {
        sendFn({ type: 'in_flight', count });
        return;
      } catch {
        writeFallback(count);
        return;
      }
    }
    writeFallback(count);
  };

  const dispose = (): void => {
    report(0);
    if (filePath) {
      try {
        rmSync(filePath, { force: true });
      } catch {
        return;
      }
    }
  };

  return { report, dispose };
}
