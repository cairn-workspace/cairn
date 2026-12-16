import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devinRuntime } from '@botiverse/oar/runtimes/devin';
import { devinWireModelAtEffort } from '@cairn/shared';
import { afterAll, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('s283: live devin acp session/set_config_option wire model verification', () => {
  it('resolves swe-2-1 to swe-2-1-medium and passes live devin acp session open', async (ctx) => {
    const inst = await devinRuntime.installation(process.env);
    if (inst.kind !== 'available') {
      if (process.env.CAIRN_LIVE_DEVIN === '1') {
        throw new Error(`CAIRN_LIVE_DEVIN=1 requires devin CLI on PATH, got ${inst.kind}`);
      }
      ctx.skip();
      return;
    }

    const wireModel = devinWireModelAtEffort('devin', 'swe-2-1', 'high');
    expect(wireModel).toBe('swe-2-1-medium');

    const cwd = mkdtempSync(join(tmpdir(), 'cairn-s283-devin-live-'));
    tempDirs.push(cwd);

    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    const session = await devinRuntime.session(inst, {
      cwd,
      env,
      model: wireModel!,
      effort: 'high',
    });
    try {
      expect(session).toBeDefined();
      expect(typeof session.id).toBe('string');
      expect(session.id.length).toBeGreaterThan(0);
      console.info(`[s283-devin-live] session.id=${session.id} wireModel=${wireModel}`);
    } finally {
      await session.dispose?.();
    }
  }, 30_000);
});
