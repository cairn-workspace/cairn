import { readFileSync } from 'node:fs';
import type { z } from 'zod';
import { redactDeviceTokens } from '../../client-host/host-switch-schema.js';

export function readValidatedJsonFile<T>(
  filePath: string,
  schema: z.ZodType<T>,
  label: string,
  fallback: T,
): T {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(filePath, 'utf8')));
    if (parsed.success) return parsed.data;
    console.warn(`[cairn-host-switch] invalid ${label} schema at ${filePath}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        redactDeviceTokens(`[cairn-host-switch] failed to read ${label} ${filePath}: ${msg}`),
      );
    }
  }
  return fallback;
}
