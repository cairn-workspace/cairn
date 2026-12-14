import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireEvalSlot } from './eval-slot.js';

describe('acquireEvalSlot', () => {
  it('acquires and releases a real heavy-slots lease when enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-slot-test-'));
    try {
      const lease = await acquireEvalSlot({
        label: 'eval',
        weight: 1,
        env: {
          ...process.env,
          VITEST: 'false',
          CAIRN_HEAVY_GATE_BYPASS: '',
          CAIRN_DISABLE_PLACEMENT: '1',
          CAIRN_HEAVY_SLOTS: '2',
          CAIRN_HEAVY_SLOTS_DIR: dir,
          CAIRN_HEAVY_MIN_FREE_MB: '1',
          CAIRN_CPU_SATURATION_PERCENT: '0',
        },
      });
      expect(typeof lease.release).toBe('function');
      expect(lease.slot).toBe(1);
      lease.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns a safe noop lease when heavy gate bypass is enabled', async () => {
    const lease = await acquireEvalSlot({
      label: 'eval',
      weight: 1,
      env: {
        ...process.env,
        VITEST: 'false',
        CAIRN_HEAVY_GATE_BYPASS: '1',
        CAIRN_DISABLE_PLACEMENT: '1',
      },
    });
    expect(typeof lease.release).toBe('function');
    lease.release();
  });
});
