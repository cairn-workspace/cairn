import { execFile } from 'node:child_process';
import { homedir, setPriority } from 'node:os';
import { promisify } from 'node:util';
import { scanOutsideUsage } from '@cairn/oar-runtime/outside-usage';
import { type OutsideUsageRow, outsideUsageRowSchema } from '@cairn/shared';
import { z } from 'zod';

export const OUTSIDE_USAGE_COMMAND = 'usage-scan';
const LOWEST_PRIORITY = 19;
const SCAN_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const run = promisify(execFile);

export async function scanOutsideUsageInProcess(options: {
  readonly command: { readonly command: string; readonly args: readonly string[] };
  readonly cairnDirs: readonly string[];
  readonly since: number;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}): Promise<OutsideUsageRow[]> {
  const { stdout, stderr } = await run(
    options.command.command,
    [
      ...options.command.args,
      '--since',
      String(options.since),
      ...options.cairnDirs.flatMap((dir) => ['--cairn-dir', dir]),
    ],
    { signal: options.signal, timeout: SCAN_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES },
  );
  for (const line of stderr.split('\n').filter((entry) => entry.startsWith('usage-scan '))) {
    options.log(line);
  }
  return z.array(outsideUsageRowSchema).parse(JSON.parse(stdout));
}

export async function runOutsideUsageScan(options: {
  readonly since: number;
  readonly cairnDirs: readonly string[];
}): Promise<void> {
  try {
    setPriority(0, LOWEST_PRIORITY);
  } catch {
    void 0;
  }
  const rows = await scanOutsideUsage({ userHome: homedir(), ...options }, (tool, error) => {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`usage-scan ${tool} failed: ${reason}\n`);
  });
  process.stdout.write(JSON.stringify(rows));
}
