import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createAwakeController } from '../src/node/client-host/awake.js';
import { otelConfigEnv } from '../src/node/otel.js';

const tempDirs: string[] = [];
const lockedDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of lockedDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('shared node client-host and otel error logging (#6365)', () => {
  test('createAwakeController logs warning when caffeinate release kill throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctrl = createAwakeController({
      platform: 'darwin',
      spawner: {
        spawn: () => ({
          kill: () => {
            throw new Error('kill failed');
          },
          onExit: () => {},
        }),
      },
    });
    ctrl.setMode('always');
    ctrl.setMode('off');

    expect(warn).toHaveBeenCalledWith(
      '[awake] failed to release caffeinate hold',
      expect.objectContaining({ err: 'kill failed' }),
    );
  });

  test('otelConfigEnv logs warning on non-ENOENT env file read error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-otel-errlog-'));
    tempDirs.push(dir);
    const file = join(dir, 'otel.env');
    writeFileSync(file, 'OTEL_SERVICE_NAME=test\n', { mode: 0o600 });
    chmodSync(dir, 0o400);
    lockedDirs.push(dir);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    otelConfigEnv({ CAIRN_OTEL_ENV_FILE: file });

    expect(warn).toHaveBeenCalledWith(
      '[otel] failed to read otel env file',
      expect.objectContaining({ path: file }),
    );
  });
});
