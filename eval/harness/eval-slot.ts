import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface EvalSlotLease {
  release: () => void;
  slot?: number;
}

const NOOP_LEASE: EvalSlotLease = { release: () => {} };

export async function acquireEvalSlot({
  label = 'eval',
  weight = 2,
  env = process.env,
}: {
  label?: string;
  weight?: number;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<EvalSlotLease> {
  if (env.CAIRN_DISABLE_EVAL_PLACEMENT === '1') return NOOP_LEASE;
  if (env.VITEST === 'true' && env.CAIRN_EVAL_PLACEMENT_IN_TEST !== '1') return NOOP_LEASE;
  const here = dirname(fileURLToPath(import.meta.url));
  const heavySlotsPath = resolve(here, '../../scripts/testing/heavy-slots.mjs');
  if (!existsSync(heavySlotsPath)) return NOOP_LEASE;
  try {
    const mod = (await import(pathToFileURL(heavySlotsPath).href)) as {
      acquireSlot?: (opts: Record<string, unknown>) => Promise<EvalSlotLease | null>;
    };
    if (typeof mod.acquireSlot !== 'function') return NOOP_LEASE;
    return (
      (await mod.acquireSlot({
        label,
        weight,
        wait: true,
        checkMemory: true,
        checkCpu: true,
        env,
      })) ?? NOOP_LEASE
    );
  } catch {
    return NOOP_LEASE;
  }
}
