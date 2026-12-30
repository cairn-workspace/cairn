import { afterEach, describe, expect, it, vi } from 'vitest';
import { OarStreamRecordPump } from '../src/engine/record-pump.js';

describe('OarStreamRecordPump terminal failure callback error visibility (#6365)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns when onTerminalFailure callback itself throws', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pump = new OarStreamRecordPump({
      sessionId: 'sess-pump-1',
      runEpoch: 1,
      append: async () => ({ acceptedSeq: 1 }),
      onTerminalFailure: () => {
        throw new Error('terminal callback exploded');
      },
    } as never);
    pump.fail(new Error('pump failed'));

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('onTerminalFailure');
    expect(logged).toContain('terminal callback exploded');
  });
});
